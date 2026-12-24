import { existsSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import mineflayer, { type Bot } from 'mineflayer'
import pathfinderPkg from 'mineflayer-pathfinder'
import { minecraftTools } from './actions.ts'
import { Agent } from './agent.ts'
import { inArea } from './area.ts'
import { clientCredentials } from './auth.ts'
import { accepts, isStopCommand } from './chat.ts'
import { loadConfig } from './config.ts'
import { mcpCaller, SharedContext } from './context.ts'
import { Inbox } from './inbox.ts'
import { createLlm } from './llm.ts'
import { consoleStore, memoryStore, MineShaft, type Direction } from './mine.ts'
import { rcon } from './rcon.ts'
import { rescue, StuckDetector } from './rescue.ts'
import { disguiseCommand, startCommands } from './start.ts'
import { playerCommand, teleport, type Teleport } from './teleport.ts'

const path = process.argv[2]
if (!path) {
  console.error('usage: npm start -- missions/<file>.yaml')
  process.exit(1)
}
const config = loadConfig(path)
const complete = createLlm(config)
console.log(`[start] mission file ${path}; model ${config.llm.model} at ${config.llm.baseURL}`)
console.log(`[start] joining Minecraft server ${config.server.host}:${config.server.port} as ${config.name}`)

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
  if (!config.context) {
    console.log('[context] off: the mission file has no context block')
    return
  }
  const { url, agent, keycloakUrl, keycloakRealm, secretFile, domain, forum, pollSeconds } = config.context
  const clientId = `split-brain-agent-${agent}`
  console.log(`[context] MCP server ${url}, forum ${domain}/${forum}, polled every ${pollSeconds}s`)
  console.log(`[context] client ${clientId}, secret file ${secretFile}, Keycloak ${keycloakUrl} realm ${keycloakRealm}`)
  if (!existsSync(secretFile)) {
    console.warn('[context] there is no secret file; running without shared context')
    return
  }
  const tokens = clientCredentials({ keycloakUrl, realm: keycloakRealm, clientId, secretFile })
  return new SharedContext(config.name, config.context, mcpCaller(url, tokens))
}
const shared = sharedContext()

let shaft: MineShaft | undefined

function createShaft(): MineShaft {
  const run = serverConsole()
  if (!run) console.warn('[mine] no server console password: the mine will be forgotten on restart')
  const share = shared?.tools().find((t) => t.name === 'share')
  return new MineShaft({
    bot,
    name: config.name,
    store: run ? consoleStore(run) : memoryStore(),
    area: config.area,
    announce: (text) => {
      bot.chat(text)
      void Promise.resolve(share?.run({ message: text }, shutdown.signal))
        .catch((error) => console.warn('[mine] could not share:', (error as Error).message))
    },
  })
}

/** "mine here": the operator picks the entrance by standing on it and facing the way to dig. */
async function onMineHere(username: string) {
  const player = bot.players[username]?.entity
  let answer: string
  if (!config.chat.operators.includes(username)) answer = 'Only listed operators can place my mine.'
  else if (!player || !shaft) answer = 'I cannot see you; come closer.'
  else {
    // Yaw 0 faces north and grows counterclockwise.
    const quarter = ((Math.round(player.yaw / (Math.PI / 2)) % 4) + 4) % 4
    const dir: Direction = (['north', 'west', 'south', 'east'] as const)[quarter]!
    answer = await shaft.open(player.position, dir).catch((error) => (error as Error).message)
  }
  bot.whisper(username, answer)
}

function status(bot: Bot): string {
  const p = bot.entity.position
  const online = Object.keys(bot.players).filter((n) => n !== bot.username)
  return [
    `position (${p.x.toFixed(0)}, ${p.y.toFixed(0)}, ${p.z.toFixed(0)}) in ${bot.game.dimension}`,
    ...(inArea(config.area, p) ? [] : ['OUTSIDE your area: go back inside']),
    `health ${bot.health}/20, food ${bot.food}/20`,
    bot.time.isDay ? 'day' : 'night',
    `holding ${bot.heldItem?.name ?? 'nothing'}`,
    ...(shaft ? [shaft.describe()] : []),
    `players online: ${online.join(', ') || 'none'}`,
  ].join('; ')
}

/** Runs server console commands, if the password is set. */
function serverConsole() {
  const { host = config.server.host, port, passwordEnv } = config.rcon
  const password = process.env[passwordEnv]
  return password ? (commands: string[]) => rcon(host, port, password, commands) : undefined
}

const stuck = new StuckDetector(config.rescue.afterFailures)

function onWalk(arrived: boolean, target: string) {
  if (!config.rescue.enabled) return
  if (arrived) stuck.arrived()
  else if (stuck.failed(bot.entity.position, target)) void onStuck()
}

async function onStuck() {
  const from = bot.entity.position.floored()
  const online = Object.keys(bot.players).filter((n) => n !== bot.username)
  let outcome: string
  try {
    const run = serverConsole()
    if (!run) throw new Error('I have no server console password')
    const to = await rescue(config, run, online)
    // Otherwise a walk under way would carry the bot back.
    bot.pathfinder.setGoal(null)
    agent?.resume()
    outcome = `I was stuck at ${from} and teleported to ${to}.`
    inbox.push({ source: 'game', text: `You were stuck at ${from} and have been teleported to ${to}. Carry on, and avoid that spot.` })
  } catch (error) {
    outcome = `I am stuck at ${from} and could not get out: ${(error as Error).message}.`
  }
  console.warn(`[rescue] ${outcome}`)
  for (const name of config.chat.operators.filter((n) => online.includes(n))) bot.whisper(name, outcome)
}

async function onTeleport(kind: Teleport, username: string) {
  const run = serverConsole()
  let answer = 'Teleporting is not set up: I have no server console password.'
  try {
    if (run) {
      answer = await teleport(kind, config, username, async (command) => {
        const [reply = ''] = await run([command])
        console.log(`[teleport] ${username}: ${command} -> ${reply}`)
        // Otherwise a walk or follow already under way would carry the bot off again.
        if (command.startsWith(`tp ${config.name} `)) bot.pathfinder.setGoal(null)
        return reply
      })
    }
  } catch (error) {
    console.error('[teleport]', (error as Error).message)
    answer = 'I could not reach the server console.'
  }
  bot.whisper(username, answer)
}

async function applyStart(bot: Bot) {
  if (!config.start) return
  const run = serverConsole()
  if (!run) {
    console.warn(`[start] ${config.rcon.passwordEnv} is not set; skipping start position and equipment`)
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
    const replies = await run(commands)
    commands.forEach((command, i) => console.log(`[start] ${command} -> ${replies[i]}`))
    await sleep(1000) // let the items and the new position reach the bot
  } catch (error) {
    // Starting without the kit beats not starting.
    console.error('[start]', (error as Error).message)
  }
}

async function applyAppearance() {
  if (!config.appearance) return
  const run = serverConsole()
  if (!run) {
    console.warn(`[appearance] ${config.rcon.passwordEnv} is not set; skipping disguise`)
    return
  }
  try {
    const command = disguiseCommand(config.name, config.appearance.disguise)
    const [reply] = await run([command])
    console.log(`[appearance] ${command} -> ${reply}`)
  } catch (error) {
    console.error('[appearance]', (error as Error).message)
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
  const command = playerCommand(config, text, whisper)
  if (command === 'mine') return void onMineHere(username)
  if (command) return void onTeleport(command, username)
  inbox.push({ source: whisper ? 'whisper' : 'chat', from: username, text })
}

bot.on('chat', (username, message) => onPlayerMessage(username, message, false))
bot.on('whisper', (username, message) => onPlayerMessage(username, message, true))
bot.on('death', () => inbox.push({ source: 'game', text: 'You died and will respawn. Your inventory may be lost.' }))

// Every spawn, not just the first: the server may drop a disguise on death.
bot.on('spawn', () => void applyAppearance())
bot.once('spawn', async () => {
  console.log(`${config.name} joined ${config.server.host}:${config.server.port} (${bot.version})`)
  await applyStart(bot)
  if (shutdown.signal.aborted) return
  shaft = createShaft()
  await shaft.load().catch((error) => console.error('[mine]', (error as Error).message))
  const tools = [...minecraftTools(bot, config.movement, config.area, shaft, serverConsole(), onWalk), ...(shared?.tools() ?? [])]
  agent = new Agent({
    config, inbox, complete, tools,
    status: () => status(bot),
    online: () => Object.keys(bot.players).filter((n) => n !== bot.username),
    busy: () => bot.pathfinder.goal !== null,
  })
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
