/**
 * The web console: every agent's view on one page, and chat with each. It serves the viewer's page
 * and assets itself, so the browser downloads them once for all agents, and passes the live data and
 * the chat through to each agent. Usage: server.ts [bots.json]
 */
import { readFileSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { connect } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { timingSafeEqual, createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { z } from 'zod'
import { rcon } from '../rcon.ts'
import { drawingScript, publicDir } from '../viewer.ts'
import { createPantry, pantryConfig, type Pantry } from './pantry.ts'

const require = createRequire(import.meta.url)

const botList = z.array(z.strictObject({
  key: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  view: z.url(), // the agent's viewer port
  chat: z.url(), // the agent's console port
}))
export type BotLink = z.infer<typeof botList>[number]

const hash = (text: string) => createHash('sha256').update(text).digest()

/** Basic authentication with any user name. No password means no check. */
function allowed(request: IncomingMessage, password: string | undefined): boolean {
  if (!password) return true
  const [scheme, encoded = ''] = (request.headers.authorization ?? '').split(' ')
  const given = Buffer.from(encoded, 'base64').toString()
  return scheme === 'Basic' && timingSafeEqual(hash(given.slice(given.indexOf(':') + 1)), hash(password))
}

/** socket.io is told to connect to the page's path + "socket.io", so this names the agent. */
const SOCKET = /^\/view\/([a-z0-9-]+?)socket\.io(\/.*)$/

export function createConsole(bots: BotLink[], password?: string, pantry?: Pantry) {
  const express = require('express')
  const compression = require('compression')
  const find = (key: string) => bots.find((b) => b.key === key)

  /** Where a live data request goes, if it is one. */
  function liveData(url: string) {
    const match = SOCKET.exec(url)
    const bot = match && find(match[1]!)
    return bot ? { to: new URL(bot.view), path: `/socket.io${match[2]}` } : undefined
  }

  function forward(request: IncomingMessage, response: ServerResponse, to: URL, path: string) {
    const headers = { ...request.headers, host: to.host }
    delete headers.authorization
    const upstream = httpRequest({ host: to.hostname, port: to.port, path, method: request.method, headers }, (reply) => {
      response.writeHead(reply.statusCode!, reply.headers)
      reply.pipe(response)
    })
    upstream.on('error', () => {
      if (!response.headersSent) response.writeHead(502)
      response.end()
    })
    request.pipe(upstream)
  }

  const app = express()
  app.disable('x-powered-by')
  app.get('/healthz', (_request: unknown, response: any) => response.send('ok'))
  app.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
    if (allowed(request, password)) return next()
    response.writeHead(401, { 'www-authenticate': 'Basic realm="golem console", charset="UTF-8"' })
    response.end('Sign in to use the console.')
  })
  app.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
    const live = liveData(request.url!)
    if (live) forward(request, response, live.to, live.path)
    else next()
  })

  // The drawing script is large: mend and compress it once, not for every viewer.
  let script: Promise<{ plain: string; packed: Buffer }> | undefined
  app.get('/view/worker.js', (request: IncomingMessage, response: any, next: (error: unknown) => void) => {
    script ??= drawingScript().then(async (plain) => ({ plain, packed: await promisify(gzip)(plain) }))
    script.then(({ plain, packed }) => {
      response.set({ 'content-type': 'text/javascript', 'cache-control': 'private, max-age=3600', vary: 'accept-encoding' })
      if (!String(request.headers['accept-encoding']).includes('gzip')) return response.end(plain)
      response.set('content-encoding', 'gzip').end(packed)
    }, next)
  })
  app.use(compression())

  app.get('/', (_request: unknown, response: any) =>
    response.sendFile(fileURLToPath(new URL('public/index.html', import.meta.url))))
  app.get('/favicon.svg', (_request: unknown, response: any) =>
    response.sendFile(fileURLToPath(new URL('public/favicon.svg', import.meta.url))))

  app.get('/api/bots', async (_request: unknown, response: any) => {
    const online = (bot: BotLink) => fetch(new URL('/chat?after=9007199254740991', bot.chat), { signal: AbortSignal.timeout(2000) })
      .then((reply) => reply.ok, () => false)
    response.json(await Promise.all(bots.map(async (b) => ({ key: b.key, name: b.name, online: await online(b) }))))
  })

  app.get('/api/settings/pantry', async (_request: unknown, response: any) =>
    pantry ? response.json(await pantry.status()) : response.status(404).end())
  // Only JSON, which another site cannot send with the browser's sign-in without asking first.
  app.post('/api/settings/pantry', express.json(), async (request: any, response: any) => {
    if (!pantry) return response.status(404).end()
    const body = z.strictObject({ enabled: z.boolean() }).safeParse(request.body)
    if (!request.is('application/json') || !body.success) return response.status(400).end()
    try {
      await pantry.setEnabled(body.data.enabled)
    } catch (error) {
      return response.status(502).json({ problem: (error as Error).message })
    }
    response.json(await pantry.status())
  })

  app.all('/api/bots/:key/chat', (request: any, response: any) => {
    const bot = find(request.params.key)
    if (!bot) return response.status(404).end()
    const query = request.url.indexOf('?')
    forward(request, response, new URL(bot.chat), `/chat${query < 0 ? '' : request.url.slice(query)}`)
  })

  // Browsers draw many views at once here, so each gets one drawing worker rather than four.
  let page: string | undefined
  app.get('/view/index.js', (_request: unknown, response: any) => {
    page ??= readFileSync(join(publicDir(), 'index.js'), 'utf8').replace('=4){this.sectionMeshs', '=1){this.sectionMeshs')
    response.type('js').set('cache-control', 'private, max-age=3600').send(page)
  })
  app.get('/view/:key', (request: any, response: any, next: () => void) =>
    find(request.params.key) ? response.sendFile(join(publicDir(), 'index.html')) : next())
  app.use('/view', express.static(publicDir(), { index: false, redirect: false, maxAge: '1h' }))

  const server = createServer(app)
  server.on('upgrade', (request, socket, head) => {
    const live = allowed(request, password) && liveData(request.url!)
    if (!live) return socket.destroy()
    const upstream = connect(Number(live.to.port || 80), live.to.hostname, () => {
      const lines = [`GET ${live.path} HTTP/1.1`]
      for (let i = 0; i < request.rawHeaders.length; i += 2) {
        const name = request.rawHeaders[i]!
        if (!/^(host|authorization)$/i.test(name)) lines.push(`${name}: ${request.rawHeaders[i + 1]}`)
      }
      upstream.write(`${lines.join('\r\n')}\r\nHost: ${live.to.host}\r\n\r\n`)
      upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })
  return server
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const path = process.argv[2]
  // Without a list, one agent run locally with VIEWER_PORT=3007 CHAT_PORT=3008.
  const bots = botList.parse(path ? JSON.parse(readFileSync(path, 'utf8'))
    : [{ key: 'scout', name: 'Scout', view: 'http://localhost:3007', chat: 'http://localhost:3008' }])
  const port = Number(process.env.PORT ?? 8080)
  const password = process.env.CONSOLE_PASSWORD
  if (!password) console.warn('[console] CONSOLE_PASSWORD is not set: anyone who can reach this can instruct the agents')
  // Without a password, a local run is for this machine only.
  const host = password || process.env.KUBERNETES_SERVICE_HOST ? undefined : '127.0.0.1'
  let pantry: Pantry | undefined
  if (process.env.PANTRY) {
    const config = pantryConfig.parse(JSON.parse(process.env.PANTRY))
    const secret = process.env.RCON_PASSWORD
    pantry = createPantry(config, secret ? (commands) => rcon(config.host, config.port, secret, commands) : undefined)
    pantry.start()
  }
  createConsole(bots, password, pantry).listen(port, host, () => console.log(`[console] http://localhost:${port}, ${bots.length} agents`))
  process.once('SIGTERM', () => process.exit(0))
}
