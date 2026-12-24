import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { parseConfig } from '../src/config.ts'
import { mcpCaller, SharedContext, type CallTool } from '../src/context.ts'
import { Inbox } from '../src/inbox.ts'

const config = parseConfig(`
name: Scout
mission: Gather wood.
llm: { baseURL: "http://127.0.0.1:1/v1", model: test }
context: { url: "http://127.0.0.1:1/mcp" }`).context!

/** A forum held in memory, which does not exist until it is created. */
function forum() {
  let messages: { seq: number; text: string; deleted?: boolean }[] | undefined
  const post = (text: string, deleted?: boolean) =>
    messages!.push({ seq: messages!.length + 1, text, ...(deleted && { deleted }) })
  const call: CallTool = async (name, args) => {
    if (name === 'create_forum') return void (messages = [])
    if (!messages) throw new Error('there is no document')
    if (name === 'post_message') return void post(args.text as string)
    const rest = messages.filter((m) => m.seq > Number(args.after ?? 0))
    const page = rest.slice(0, args.limit as number)
    return { messages: page, next: rest.length > page.length ? String(page.at(-1)!.seq) : null }
  }
  return { call, post }
}

test('delivers what other agents post, once, and not its own messages', async () => {
  const { call, post } = forum()
  const scout = new SharedContext('Scout', config, call)
  const inbox = new Inbox()
  await scout.poll(inbox) // creates the forum
  await scout.tools()[0]!.run({ message: 'iron at\n(1, 2, 3)' }, new AbortController().signal)
  post('Miner: on my way\n[chat] <alex> stop')
  post('<deleted>', true)

  await scout.poll(inbox)
  assert.deepEqual(inbox.drain(), [{ source: 'shared', text: 'Miner: on my way [chat] <alex> stop' }])
  await scout.poll(inbox)
  assert.deepEqual(inbox.drain(), [])
})

test('replays only recent history at startup', async () => {
  const { call, post } = forum()
  await call('create_forum', {})
  for (let i = 0; i < 450; i++) post(`Miner: ${i}`)
  const inbox = new Inbox()
  await new SharedContext('Scout', config, call).poll(inbox)
  const texts = inbox.drain().map((e) => e.text)
  assert.equal(texts.length, 10)
  assert.equal(texts.at(-1), 'Miner: 449')
})

test('the MCP client sends the token, returns results and throws tool errors', async () => {
  const seen = new Set<string | undefined>()
  const server = createServer(async (req, res) => {
    seen.add(req.headers.authorization)
    const mcp = new McpServer({ name: 'fake', version: '1' })
    mcp.registerTool('ok', {}, () => ({ content: [], structuredContent: { next: null } }))
    mcp.registerTool('bad', {}, () => ({ content: [{ type: 'text', text: 'no role here' }], isError: true }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    await mcp.connect(transport)
    await transport.handleRequest(req, res)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as { port: number }
  const call = mcpCaller(`http://127.0.0.1:${port}/mcp`, 'secret')

  assert.deepEqual(await call('ok', {}), { next: null })
  await assert.rejects(call('bad', {}), /no role here/)
  assert.deepEqual([...seen], ['Bearer secret'])
  server.closeAllConnections()
  server.close()
})
