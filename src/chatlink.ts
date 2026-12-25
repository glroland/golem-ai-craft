/**
 * The chat the web console shows and sends to, served on a port of its own: whoever reaches it
 * instructs the agent, so it must never be routed to outside the cluster.
 */
import { createServer, type Server } from 'node:http'
import type { Bot } from 'mineflayer'

/** Who console messages come from. A reply to it is kept here rather than sent to the server. */
export const CONSOLE = 'console'
const KEEP = 200
const MAX_TEXT = 500

export interface ChatMessage {
  id: number
  from: string
  text: string
  whisper: boolean
  at: number
}

/** Call once the bot has spawned: mineflayer adds its chat methods after createBot returns. */
export function startChatLink(bot: Bot, name: string, port: number, onMessage: (text: string) => void): Server {
  const messages: ChatMessage[] = []
  // Ids start again when the agent restarts; this tells a reader that they have.
  const session = Date.now()
  let next = 1
  const record = (from: string, text: string, whisper = false) => {
    messages.push({ id: next++, from, text, whisper, at: Date.now() })
    if (messages.length > KEEP) messages.shift()
  }

  const say = bot.chat.bind(bot)
  const whisper = bot.whisper.bind(bot)
  bot.chat = (text) => {
    record(name, text)
    say(text)
  }
  bot.whisper = (to, text) => {
    record(name, to === CONSOLE ? text : `(to ${to}) ${text}`, true)
    if (to !== CONSOLE) whisper(to, text)
  }
  // Its own messages are recorded above, as they are sent.
  bot.on('chat', (from, text) => void (from !== name && record(from, text)))
  bot.on('whisper', (from, text) => void (from !== name && record(from, text, true)))

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://agent')
    const reply = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify(body))
    }
    if (url.pathname !== '/chat') return reply(404, { error: 'not found' })
    if (request.method === 'GET') {
      const after = Number(url.searchParams.get('after')) || 0
      return reply(200, { name, session, messages: messages.filter((m) => m.id > after) })
    }
    // Requiring JSON keeps other web pages from posting here through a visitor's browser.
    if (request.method !== 'POST' || !request.headers['content-type']?.startsWith('application/json')) {
      return reply(405, { error: 'send JSON with POST' })
    }
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
      if (body.length > 4096) request.destroy()
    })
    request.on('end', () => {
      let text: unknown
      try {
        text = JSON.parse(body).text
      } catch {
        // Answered below.
      }
      if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) {
        return reply(400, { error: `"text" must be 1-${MAX_TEXT} characters` })
      }
      const clean = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
      record(CONSOLE, clean)
      console.log(`[console] ${clean}`)
      onMessage(clean)
      reply(202, {})
    })
  })
  server.on('error', (error) => console.error(`[console] ${error.message}`))
  server.listen(port, () => console.log(`[console] chat on port ${port}`))
  return server
}
