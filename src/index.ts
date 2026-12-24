import { setTimeout as sleep } from 'node:timers/promises'
import mineflayer, { type Bot } from 'mineflayer'
import pathfinderPkg from 'mineflayer-pathfinder'
import { minecraftTools } from './actions.ts'
import { Agent } from './agent.ts'
import { inArea } from './area.ts'
import { accepts, isStopCommand } from './chat.ts'
import { loadConfig } from './config.ts'
import { mcpCaller, SharedContext } from './context.ts'
import { Inbox } from './inbox.ts'
import { createLlm } from './llm.ts'
import { rcon } from './rcon.ts'
import { startCommands } from './start.ts'

const path = process.argv[2]
if (!path) {
  console.error('usage: npm start -- missions/<file>.yaml')
  process.exit(1)
}
const config = loadConfig(path)
const complete = createLlm(config)

const bot = mineflayer.createBot({
  host: config.server.host,
  port: config.server.port,
  username: config.name,
  auth: config.server.auth,
  ...(config.server.version && { version: config.server.version }),
})
bot.loadPlugin(pathfinderPkg.pathfinder)

const inbox = new Inbox()
const shutdown = new AbortController()
let agent: Agent | undefined

function sharedContext(): SharedContext | undefined {
  if (!config.context) return
  const { url, tokenEnv } = config.context
  const token = process.env[tokenEnv]
  if (!token) {
    console.warn(`[context] ${tokenEnv} is not set; running without shared context`)
    return
  }
  return new SharedContext(config.name, config.context, mcpCaller(url, token))
}
const shared = sharedContext()

function status(bot: Bot): string {
  const p = bot.entity.position
  const online = Object.keys(bot.players).filter((n) => n !== bot.username)
  return [
    `position (${p.x.toFixed(0)}, ${p.y.toFixed(0)}, ${p.z.toFixed(0)}) in ${bot.game.dimension}`,
    ...(inArea(config.area, p) ? [] : ['OUTSIDE your area: go back inside']),
    `health ${bot.health}/20, food ${bot.food}/20`,
    bot.time.isDay ? 'day' : 'night',
    `holding ${bot.heldItem?.name ?? 'nothing'}`,
    `players online: ${online.join(', ') || 'none'}`,
  ].join('; ')
}

async function applyStart(bot: Bot) {
  if (!config.start) return
  const { host = config.server.host, port, passwordEnv } = config.rcon
  const password = process.env[passwordEnv]
  if (!password) {
    console.warn(`[start] ${passwordEnv} is not set; skipping start position and equipment`)
    return
  }
  const unknown = Object.keys(config.start.equipment).filter((item) => !bot.registry.itemsByName[item])
  if (unknown.length) console.warn(`[start] unknown items: ${unknown.join(', ')}`)
  try {
    // The inventory arrives shortly after spawn; counting too early would give everything again.
    await sleep(2000)
    // Every slot, so worn armor and the off hand count too.
    const carried = bot.inventory.slots.filter((item) => item !== null)
    const commands = startCommands(config.name, config.start, carried)
    if (!commands.length) return
    const replies = await rcon(host, port, password, commands)
    commands.forEach((command, i) => console.log(`[start] ${command} -> ${replies[i]}`))
    await sleep(1000) // let the items and the new position reach the bot
  } catch (error) {
    // Starting without the kit beats not starting.
    console.error('[start]', (error as Error).message)
  }
}

function onPlayerMessage(username: string, text: string, whisper: boolean) {
  if (!accepts(config, username, text, whisper)) return
  console.log(`[${whisper ? 'whisper' : 'chat'}] <${username}> ${text}`)
  if (isStopCommand(config, text)) {
    agent?.stop()
    bot.pathfinder.setGoal(null)
    bot.chat('Stopped.')
    return
  }
  inbox.push({ source: whisper ? 'whisper' : 'chat', from: username, text })
}

bot.on('chat', (username, message) => onPlayerMessage(username, message, false))
bot.on('whisper', (username, message) => onPlayerMessage(username, message, true))
bot.on('death', () => inbox.push({ source: 'game', text: 'You died and will respawn. Your inventory may be lost.' }))

bot.once('spawn', async () => {
  console.log(`${config.name} joined ${config.server.host}:${config.server.port} (${bot.version})`)
  await applyStart(bot)
  if (shutdown.signal.aborted) return
  const tools = [...minecraftTools(bot, config.movement, config.area), ...(shared?.tools() ?? [])]
  agent = new Agent({ config, inbox, complete, tools, status: () => status(bot) })
  inbox.push({ source: 'game', text: 'You just joined the world.' })
  void agent.run(shutdown.signal)
  void shared?.run(inbox, shutdown.signal)
})

bot.on('kicked', (reason) => console.error('Kicked:', JSON.stringify(reason)))
bot.on('error', (error) => console.error('Bot error:', error.message))
bot.on('end', (reason) => {
  console.error('Disconnected:', reason)
  if (shutdown.signal.aborted) return
  shutdown.abort()
  // Wait before exiting so a supervisor's restart doesn't trip the server's connection throttle.
  setTimeout(() => process.exit(1), 10_000)
})
// SIGTERM is what "container stop" sends.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    shutdown.abort()
    bot.quit()
    setTimeout(() => process.exit(0), 500)
  })
}
