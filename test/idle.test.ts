import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { Agent } from '../src/agent.ts'
import { parseConfig } from '../src/config.ts'
import { Inbox } from '../src/inbox.ts'
import { defineTool } from '../src/tools.ts'

const config = (tasks: string, extra = '') => parseConfig(`
name: Scout
mission: Gather wood.
llm: { baseURL: "http://127.0.0.1:1/v1", model: test }
chat: { operators: [alex] }
idle: { tasks: ${tasks}${extra} }`)

function setup(extra = '') {
  const ran: string[] = []
  const world = { online: [] as string[], busy: false, asked: 0 }
  const inbox = new Inbox()
  const chore = defineTool({ name: 'chore', description: '', input: z.object({ n: z.number() }), run: ({ n }) => {
    ran.push(`chore ${n}`)
    return 'ok'
  } })
  const agent = new Agent({
    config: config('[{ tool: chore, args: { n: 1 } }, { tool: chore, args: { n: 2 } }]', extra),
    inbox,
    tools: [chore],
    complete: async () => {
      world.asked++
      return { role: 'assistant', content: 'ok', refusal: null }
    },
    status: () => 'ok',
    online: () => world.online,
    busy: () => world.busy,
  })
  return { agent, inbox, ran, world }
}

test('idle tasks take turns without the model while the player is away', async () => {
  const { agent, ran, world } = setup()
  world.online = ['Miner'] // not someone this agent watches for
  for (let i = 0; i < 3; i++) await agent.runTurn()
  assert.deepEqual(ran, ['chore 1', 'chore 2', 'chore 1'])
  assert.equal(world.asked, 0)

  world.busy = true
  await agent.runTurn()
  assert.equal(ran.length, 3)

  world.busy = false
  world.online = ['alex']
  await agent.runTurn() // back to working with the model
  assert.equal(world.asked, 1)
  assert.equal(ran.length, 3)
})

test('stop ends idle tasks, and a message cuts one short', async () => {
  const stopped = setup()
  stopped.agent.stop()
  await stopped.agent.runTurn()
  assert.deepEqual(stopped.ran, [])

  const inbox = new Inbox()
  let cancelled = false
  const hang = defineTool({ name: 'hang', description: '', input: z.object({}), run: (_, signal) =>
    new Promise<string>(() => signal.addEventListener('abort', () => void (cancelled = true))) })
  const agent = new Agent({
    config: config('[{ tool: hang }]'), inbox, tools: [hang], status: () => 'ok',
    complete: async () => ({ role: 'assistant', content: 'ok', refusal: null }),
  })
  const running = agent.runTurn()
  inbox.push({ source: 'chat', from: 'alex', text: 'hello' })
  await running
  assert.equal(cancelled, true)
})

test('a bad idle task is rejected at startup', () => {
  const build = (tasks: string) => () => new Agent({
    config: config(tasks), inbox: new Inbox(), tools: [], status: () => '',
    complete: async () => ({ role: 'assistant', content: '', refusal: null }),
  })
  assert.throws(build('[{ tool: dance }]'), /unknown tool "dance"/)
  assert.throws(build('[{ tool: remember }]'), /idle task remember/)
})
