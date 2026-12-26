import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { startChatLink } from '../src/chatlink.ts'
import { createConsole } from '../src/console/server.ts'

const url = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
const listen = async (server: Server) => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return url(server)
}

test('the console relays chat and live data, behind the password', async (t) => {
  const sent: string[] = []
  const bot = Object.assign(new EventEmitter(), {
    chat: (text: string) => sent.push(text),
    whisper: (to: string, text: string) => sent.push(`/tell ${to} ${text}`),
  }) as any
  const heard: string[] = []
  const link = startChatLink(bot, 'Scout', 0, (text) => heard.push(text))
  await once(link, 'listening')
  const viewer = createServer((request, response) => response.end(`viewer got ${request.url}`))
  const console_ = createConsole([{ key: 'scout', name: 'Scout', view: await listen(viewer), chat: url(link) }], 'secret')
  const base = await listen(console_)
  t.after(() => [link, viewer, console_].forEach((s) => s.close()))

  const authorization = `Basic ${Buffer.from('me:secret').toString('base64')}`
  const get = (path: string) => fetch(base + path, { headers: { authorization } })
  const post = (body: string, type = 'application/json') => fetch(`${base}/api/bots/scout/chat`, {
    method: 'POST', body, headers: { authorization, 'content-type': type },
  })

  assert.equal((await fetch(`${base}/api/bots`)).status, 401)
  assert.equal((await fetch(`${base}/healthz`)).status, 200)
  assert.deepEqual(await (await get('/api/bots')).json(), [{ key: 'scout', name: 'Scout', online: true }])
  assert.equal(await (await get('/view/scoutsocket.io/?EIO=4')).text(), 'viewer got /socket.io/?EIO=4')
  assert.match(await (await get('/view/scout')).text(), /Prismarine Viewer/)
  assert.equal((await get('/favicon.svg')).headers.get('content-type'), 'image/svg+xml')
  assert.equal((await get('/view/nobody')).status, 404)

  assert.equal((await post(JSON.stringify({ text: 'come here' }))).status, 202)
  assert.equal((await post('{"text":""}')).status, 400)
  assert.equal((await post('{"text":"hi"}', 'text/plain')).status, 405)
  bot.whisper('console', 'On my way.')
  bot.chat('Hello all')
  bot.emit('chat', 'Alex', 'hi Scout')
  bot.emit('chat', 'Scout', 'Hello all')
  const { messages } = await (await get('/api/bots/scout/chat?after=0')).json() as { messages: any[] }
  assert.deepEqual(messages.map((m) => [m.from, m.text]), [
    ['console', 'come here'], ['Scout', 'On my way.'], ['Scout', 'Hello all'], ['Alex', 'hi Scout'],
  ])
  assert.deepEqual(heard, ['come here'])
  assert.deepEqual(sent, ['Hello all'], 'a reply to the console is not sent to the server')
})
