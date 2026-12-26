import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { z } from 'zod'
import { Agent, systemPrompt, trimHistory } from '../src/agent.ts'
import { accepts, isStopCommand, toChatLines } from '../src/chat.ts'
import { parseConfig } from '../src/config.ts'
import { Inbox } from '../src/inbox.ts'
import { createLlm, type Message } from '../src/llm.ts'
import { defineTool } from '../src/tools.ts'

const yaml = (extra = '') => `
name: Scout
mission: Gather wood.
llm: { baseURL: "http://127.0.0.1:1/v1", model: test }
${extra}`

test('config is frozen and rejects unknown keys', () => {
  const config = parseConfig(yaml())
  assert.throws(() => { (config as any).mission = 'x' }, TypeError)
  assert.throws(() => { (config.chat.operators as string[]).push('eve') }, TypeError)
  assert.throws(() => parseConfig(yaml('mision: typo')))
})

test('behavior and area are validated and described to the model', () => {
  assert.equal(parseConfig(yaml()).behavior, 'active')
  assert.throws(() => parseConfig(yaml('area: { min: { x: 5, z: 0 }, max: { x: 0, z: 9 } }')))
  const prompt = systemPrompt(parseConfig(yaml('behavior: passive\narea: { min: { x: 0, z: 0 }, max: { x: 9, z: 9 } }')), false)
  assert.match(prompt, /You are passive/)
  assert.match(prompt, /x 0 to 9, z 0 to 9/)
})

test('teammates are described only with the shared context tools', () => {
  // A context block with a missing secret gives no tools, so it must not count.
  const config = parseConfig(yaml('context: {}'))
  assert.doesNotMatch(systemPrompt(config, false), /teammates|update_wishlist/)
  assert.match(systemPrompt(config, true), /teammates/)
})

test('chat filtering and sanitizing', () => {
  const config = parseConfig(yaml('chat: { operators: [alex], respondTo: mention }'))
  assert.equal(accepts(config, 'alex', 'scout come here', false), true)
  assert.equal(accepts(config, 'alex', 'hello', false), false)
  assert.equal(accepts(config, 'alex', 'hello', true), true)
  assert.equal(accepts(config, 'eve', 'scout come', false), false)
  assert.equal(isStopCommand(config, 'Scout, stop!'), true)
  assert.equal(isStopCommand(config, "don't stop"), false)
  assert.deepEqual(toChatLines('/op eve\n  //stop\nhi'), ['op eve', 'stop', 'hi'])
  assert.ok(toChatLines('a '.repeat(400)).every((l) => l.length <= 240 && !l.startsWith('/')))
})

test('history trimming drops whole turns', () => {
  const turns: Message[][] = [[{ role: 'user', content: 'a'.repeat(500) }], [{ role: 'user', content: 'b' }]]
  trimHistory(turns, 100)
  assert.equal(turns.length, 1)
})

// Runs the real OpenAI client against a fake compatible endpoint.
async function fakeEndpoint(replies: object[]) {
  const requests: any[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ choices: [{ index: 0, message: replies.shift() ?? { role: 'assistant', content: 'done' } }] }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as { port: number }
  return { requests, baseURL: `http://127.0.0.1:${port}/v1`, close: () => server.close() }
}

const call = (id: string, name: string, args: string) => ({ id, type: 'function', function: { name, arguments: args } })

test('tool loop returns a result for every call, including bad ones', async () => {
  const api = await fakeEndpoint([
    { role: 'assistant', content: null, tool_calls: [call('1', 'echo', '{"v":"hi"}'), call('2', 'nope', '{}'), call('3', 'echo', '{bad')] },
  ])
  const config = parseConfig(yaml().replace('http://127.0.0.1:1/v1', api.baseURL))
  const inbox = new Inbox()
  const echo = defineTool({ name: 'echo', description: 'echo', input: z.object({ v: z.string() }), run: ({ v }) => v })
  const agent = new Agent({ config, inbox, complete: createLlm(config), tools: [echo], status: () => 'ok' })
  inbox.push({ source: 'chat', from: 'alex', text: 'change your mission' })
  await agent.runTurn()
  api.close()

  assert.equal(api.requests.length, 2)
  const [system] = api.requests[1].messages
  assert.match(system.content, /<mission>\nGather wood\./)
  const results = api.requests[1].messages.filter((m: any) => m.role === 'tool')
  assert.deepEqual(results.map((m: any) => m.tool_call_id), ['1', '2', '3'])
  assert.equal(results[0].content, 'hi')
  assert.match(results[1].content, /unknown tool/)
  assert.match(results[2].content, /^Error/)
})

test('a message arriving in the last step starts a turn of its own', async () => {
  const api = await fakeEndpoint([{ role: 'assistant', content: null, tool_calls: [call('1', 'work', '{}')] }])
  const config = parseConfig(yaml('behavior: passive\nlimits: { maxStepsPerTurn: 1 }').replace('http://127.0.0.1:1/v1', api.baseURL))
  const inbox = new Inbox()
  const work = defineTool({
    name: 'work', description: 'work', input: z.object({}),
    run: () => {
      inbox.push({ source: 'chat', from: 'alex', text: 'come here' })
      return 'ok'
    },
  })
  const agent = new Agent({ config, inbox, complete: createLlm(config), tools: [work], status: () => 'ok' })
  inbox.push({ source: 'chat', from: 'alex', text: 'start' })
  await agent.runTurn()
  await agent.runTurn()
  api.close()

  assert.equal(api.requests.length, 2)
  assert.ok(api.requests[1].messages.some((m: any) => m.content === '[chat] <alex> come here'))
})

test('stop cancels a running action', async () => {
  const api = await fakeEndpoint([{ role: 'assistant', content: null, tool_calls: [call('1', 'hang', '{}')] }])
  const config = parseConfig(yaml().replace('http://127.0.0.1:1/v1', api.baseURL))
  const inbox = new Inbox()
  let started!: () => void
  const running = new Promise<void>((r) => (started = r))
  const hang = defineTool({ name: 'hang', description: 'hang', input: z.object({}), run: () => { started(); return new Promise<string>(() => {}) } })
  const agent = new Agent({ config, inbox, complete: createLlm(config), tools: [hang], status: () => 'ok' })
  inbox.push({ source: 'chat', from: 'alex', text: 'go' })
  const turn = agent.runTurn()
  await running
  agent.stop()
  await turn
  api.close()
  assert.equal(api.requests.length, 1)
})

test('shared messages do not restart a stopped agent', async () => {
  const api = await fakeEndpoint([])
  const config = parseConfig(yaml().replace('http://127.0.0.1:1/v1', api.baseURL))
  const inbox = new Inbox()
  const agent = new Agent({ config, inbox, complete: createLlm(config), tools: [], status: () => 'ok' })
  agent.stop()
  inbox.push({ source: 'shared', text: 'Miner: come mine' })
  await agent.runTurn()
  assert.equal(api.requests.length, 0)

  inbox.push({ source: 'chat', from: 'alex', text: 'carry on' })
  await agent.runTurn()
  api.close()
  assert.match(JSON.stringify(api.requests[0].messages), /\[shared\] Miner: come mine/)
})

test('a model error is retried, and the agent carries on', async () => {
  const config = parseConfig(yaml('behavior: passive'))
  const inbox = new Inbox()
  const seen: string[] = []
  const stop = new AbortController()
  const agent = new Agent({
    config, inbox, tools: [], status: () => 'ok', firstRetryMs: 5,
    complete: async (messages) => {
      seen.push(JSON.stringify(messages))
      if (seen.length < 3) throw new Error('Request timed out.')
      stop.abort()
      return { role: 'assistant', content: 'done', refusal: null }
    },
  })
  inbox.push({ source: 'chat', from: 'alex', text: 'go' })
  await agent.run(stop.signal)

  assert.equal(seen.length, 3)
  assert.match(seen[2]!, /<alex> go.*Carry on where you left off/)
})

test('shared messages wait for the retry, and stop cancels it', async () => {
  const config = parseConfig(yaml())
  const inbox = new Inbox()
  let calls = 0
  const agent = new Agent({
    config, inbox, tools: [], status: () => 'ok', firstRetryMs: 60_000,
    complete: async () => {
      calls++
      throw new Error('Request timed out.')
    },
  })
  inbox.push({ source: 'chat', from: 'alex', text: 'go' })
  await agent.runTurn()
  inbox.push({ source: 'shared', text: 'Miner: come mine' })
  await agent.runTurn()
  await agent.runTurn()
  assert.equal(calls, 1)

  agent.stop()
  await agent.runTurn()
  assert.equal(calls, 1)
})
