import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { clientCredentials, describeToken, PermanentError } from '../src/auth.ts'
import { parseConfig } from '../src/config.ts'
import { mcpCaller, SharedContext, type CallTool } from '../src/context.ts'
import { Inbox } from '../src/inbox.ts'

const config = parseConfig(`
name: Scout
mission: Gather wood.
llm: { baseURL: "http://127.0.0.1:1/v1", model: test }
context: { url: "http://127.0.0.1:1/mcp" }`).context!

test('the environment replaces context settings, and the MCP URL comes from the base URL', () => {
  const parse = (context: string, env: Record<string, string> = {}) =>
    parseConfig(`{ name: Scout, mission: m, llm: { baseURL: "http://127.0.0.1:1/v1", model: test }, ${context} }`, env).context
  const defaults = parse('context: {}')!
  assert.equal(defaults.url, 'https://evolved.home.glroland.com/split-brain/mcp')
  assert.ok(defaults.secretFile.startsWith('/') && defaults.secretFile.endsWith('/.config/split-brain/golem-dev.secret'))
  const env = parse('context: { url: "http://file/x", agent: golem-1 }', { SPLIT_BRAIN_URL: 'https://env/mcp', SPLIT_BRAIN_AGENT: 'golem-2' })!
  assert.equal(env.url, 'https://env/mcp')
  assert.ok(env.secretFile.endsWith('/golem-2.secret'))
  assert.throws(() => parse('context: {}', { KEYCLOAK_URL: 'http://elsewhere/sso' }), /https/)
  assert.equal(parse('behavior: active', { SPLIT_BRAIN_URL: 'https://env' }), undefined)
})

test('tokens are reused, renewed before expiry and never retried on bad credentials', async () => {
  const bodies: string[] = []
  let status = 200
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    bodies.push(body)
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(status === 200
      ? { access_token: `token-${bodies.length}`, expires_in: 1000 }
      : { error: 'invalid_client' }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as { port: number }
  const dir = mkdtempSync(join(tmpdir(), 'golem-'))
  const secretFile = join(dir, 'a.secret')
  writeFileSync(secretFile, 'hush\n')
  let time = 0
  const tokens = clientCredentials({ keycloakUrl: `http://127.0.0.1:${port}`, realm: 'r', clientId: 'c', secretFile }, () => time)

  assert.deepEqual(await Promise.all([tokens.get(), tokens.get()]), ['token-1', 'token-1'])
  assert.equal(bodies[0], 'grant_type=client_credentials&client_id=c&client_secret=hush')
  time = 699_000
  assert.equal(await tokens.get(), 'token-1')
  time = 701_000 // within 5 minutes of expiry
  assert.equal(await tokens.get(), 'token-2')
  tokens.invalidate('token-2')
  status = 401
  await assert.rejects(tokens.get(), (e) => e instanceof PermanentError && /invalid_client/.test(e.message) && !/hush/.test(e.message))
  status = 503
  await assert.rejects(tokens.get(), (e) => !(e instanceof PermanentError))
  server.closeAllConnections()
  server.close()
  rmSync(dir, { recursive: true })
})

test('a refused token is replaced and retried once, on a new connection', async () => {
  let accepted = 'Bearer t2'
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== accepted) return void res.writeHead(401).end('unauthorized')
    const mcp = new McpServer({ name: 'fake', version: '1' })
    mcp.registerTool('ok', {}, () => ({ content: [], structuredContent: { next: null } }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    await mcp.connect(transport)
    await transport.handleRequest(req, res)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as { port: number }
  let issued = 1
  const call = mcpCaller(`http://127.0.0.1:${port}/mcp`, { get: async () => `t${issued}`, invalidate: () => issued++ })

  assert.deepEqual(await call('ok', {}), { next: null })
  assert.equal(issued, 2)
  accepted = 'Bearer never'
  await assert.rejects(call('ok', {}), PermanentError)
  assert.equal(issued, 3)
  server.closeAllConnections()
  server.close()
})

test('a token is described without revealing it', () => {
  assert.equal(describeToken('s3cretvalue'), '11 characters, not a JWT')
  const claims = Buffer.from(JSON.stringify({ azp: 'agent-a', exp: 1000 })).toString('base64url')
  const jwt = describeToken(`e30.${claims}.signature`)
  assert.match(jwt, /client agent-a.*EXPIRED 1970/)
  assert.doesNotMatch(jwt, /signature/)
})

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
  const call = mcpCaller(`http://127.0.0.1:${port}/mcp`, { get: async () => 'secret', invalidate: () => {} })

  assert.deepEqual(await call('ok', {}), { next: null })
  await assert.rejects(call('bad', {}), /no role here/)
  assert.deepEqual([...seen], ['Bearer secret'])
  server.closeAllConnections()
  server.close()
})
