import { existsSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import mineflayer, { type Bot } from 'mineflayer'
import pathfinderPkg from 'mineflayer-pathfinder'
import { minecraftTools } from './actions.ts'
import { Agent } from './agent.ts'
import { inArea } from './area.ts'
import { clientCredentials } from './auth.ts'
import { Builder, memoryDocuments } from './build.ts'
import { accepts, isStopCommand } from './chat.ts'
import { CONSOLE, startChatLink } from './chatlink.ts'
import { loadConfig } from './config.ts'
import { mcpCaller, SharedContext } from './context.ts'
import { Inbox } from './inbox.ts'
import { HOSTILE_MOBS, Knowledge } from './knowledge.ts'
import { createLlm } from './llm.ts'
import { consoleStore, memoryStore, MineShaft, type Direction } from './mine.ts'
import { rcon } from './rcon.ts'
import { rescue, StuckDetector } from './rescue.ts'
import { disguiseCommand, startCommands } from './start.ts'
import { deathReport, selfDefense } from './survival.ts'
import { playerCommand, teleport, type Teleport } from './teleport.ts'
import { startViewer } from './viewer.ts'

const path = process.argv[2]
if (!path) {
  console.error('usage: npm start -- missions/<file>.yaml')
  process.exit(1)
}
const config = loadConfig(path)
const complete = createLlm(config)
console.log(`[start] mission file ${path}; model ${config.llm.model} at ${config.llm.baseURL}`)
console.log(`[start] joining Minecraft server ${config.server.host}:${config.server.port} as ${config.name}`)

// Set by the chart to space agents out: the server throttles connections from one address.
const joinDelay = Number(process.env.JOIN_DELAY_SECONDS) || 0
if (joinDelay > 0) {
  console.log(`[start] waiting ${joinDelay}s before joining, so that agents do not connect together`)
  // As PID 1 in a container, a signal without a handler would be ignored.
  const quit = () => process.exit(0)
  process.once('SIGINT', quit).once('SIGTERM', quit)
  await sleep(joinDelay * 1000)
  process.off('SIGINT', quit).off('SIGTERM', quit)
}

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

/** The forum for talking to other agents, and the documents of what they all know. */
function sharedContext(): { forum: SharedContext; knowledge: Knowledge } | undefined {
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
  const call = mcpCaller(url, tokens)
  return { forum: new SharedContext(config.name, config.context, call), knowledge: new Knowledge(config.name, domain, call) }
}
const { forum: shared, knowledge } = sharedContext() ?? {}

let shaft: MineShaft | undefined
let builder: Builder | undefined

function createBuilder(): Builder | undefined {
  if (!config.build) return
  const run = serverConsole()
  if (!run) {
    console.warn(`[build] off: ${config.rcon.passwordEnv} is not set, and building goes through the server console`)
    return
  }
  if (!knowledge) console.warn('[build] no shared context: plans and requests will be forgotten on restart')
  return new Builder({
    bot, run, name: config.name, limits: config.build, area: config.area, documents: knowledge ?? memoryDocuments(),
  })
}

function createShaft(): MineShaft {
  const run = serverConsole()
  if (!run) console.warn('[mine] no server console password: the mine will be forgotten on restart')
  return new MineShaft({
    bot,
    name: config.name,
    store: run ? consoleStore(run) : memoryStore(),
    area: config.area,
    announce: (text) => bot.chat(text),
    record: (mine, got) => void knowledge?.mine(mine, got),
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
    ...(builder ? [builder.describe()] : []),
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

let deathMessage = { text: '', at: 0 }
let attacker = { name: '', at: 0 }

/** Note what was going on at once: the respawn that follows moves the bot and empties it. */
async function onDeath() {
  const position = bot.entity.position.clone()
  const dimension = bot.game.dimension
  const died = Date.now()
  const nearby = Object.values(bot.entities)
    .filter((e) => HOSTILE_MOBS.includes(e.name ?? '') && e.position.distanceTo(position) <= 16)
    .map((e) => e.name)
  const circumstances = [
    `food ${bot.food}/20, ${bot.time.isDay ? 'day' : 'night'}, holding ${bot.heldItem?.name ?? 'nothing'}.`,
    `Hostile mobs nearby: ${nearby.join(', ') || 'none seen'}.`,
    ...(died - attacker.at < 10_000 ? [`Last hurt by: ${attacker.name}.`] : []),
    `Last actions: ${agent?.recentActions().join(' | ') || 'none'}.`,
  ].join(' ')
  // The server's death message may arrive just before or after, as may the respawned inventory.
  await sleep(2000)
  // A walk under way was planned from where the bot died.
  bot.pathfinder.setGoal(null)
  agent?.resume()
  inbox.push({ source: 'game', text: deathReport(position, dimension, bot.inventory.items()) })
  const message = Math.abs(deathMessage.at - died) < 5000 ? deathMessage.text : `${config.name} died (cause unknown)`
  await knowledge?.death({ message, position, dimension, circumstances }, complete, shutdown.signal)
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

/** From the web console, which may instruct the agent whatever the chat settings say. */
function onConsoleMessage(text: string) {
  if (isStopCommand(config, text)) {
    agent?.stop()
    bot.pathfinder.setGoal(null)
    bot.whisper(CONSOLE, 'Stopped.')
    return
  }
  inbox.push({ source: 'whisper', from: CONSOLE, text })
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
bot.on('death', () => void onDeath())
bot.on('message', (message) => {
  const text = message.toString()
  // Only the server sends "death." messages; a player cannot fake one in chat.
  if (message.translate?.startsWith('death.') && text.startsWith(`${config.name} `)) deathMessage = { text, at: Date.now() }
})
const defend = selfDefense(bot)
let warned = 0

bot.on('entityHurt', (entity, source) => {
  if (entity !== bot.entity || !source) return
  attacker = { name: source.username ?? source.name ?? 'unknown', at: Date.now() }
  if (!HOSTILE_MOBS.includes(source.name ?? '')) return
  void defend(source).catch((error) => console.warn(`[defend] ${(error as Error).message}`))
  // Now and then, not on every hit, so the model can chase it off or get away.
  if (Date.now() - warned < 15_000) return
  warned = Date.now()
  inbox.push({ source: 'game', text: `A ${source.name} is attacking you (health ${bot.health}/20). Fight it with attack_mob or get away.` })
})

// Every spawn, not just the first: the server may drop a disguise on death.
bot.on('spawn', () => void applyAppearance())
bot.once('spawn', async () => {
  console.log(`${config.name} joined ${config.server.host}:${config.server.port} (${bot.version})`)
  // Before anything is said, so that all of it is shown.
  if (config.viewer?.chatPort) {
    const link = startChatLink(bot, config.name, config.viewer.chatPort, onConsoleMessage)
    shutdown.signal.addEventListener('abort', () => link.close())
  }
  await applyStart(bot)
  if (shutdown.signal.aborted) return
  if (config.viewer) {
    try {
      shutdown.signal.addEventListener('abort', startViewer(bot, config.viewer))
    } catch (error) {
      console.error(`[viewer] ${(error as Error).message}`)
    }
  }
  shaft = createShaft()
  await shaft.load().catch((error) => console.error('[mine]', (error as Error).message))
  builder = createBuilder()
  await builder?.load().catch((error) => console.error('[build]', (error as Error).message))
  const tools = [
    ...minecraftTools(bot, config.movement, config.area, shaft, serverConsole(), onWalk, knowledge, builder),
    ...(shared?.tools() ?? []),
    ...(knowledge?.tools() ?? []),
  ]
  agent = new Agent({
    config, inbox, complete, tools,
    status: () => status(bot),
    online: () => Object.keys(bot.players).filter((n) => n !== bot.username),
    busy: () => bot.pathfinder.goal !== null,
    knowledge: () => knowledge?.digest() ?? '',
  })
  inbox.push({ source: 'game', text: 'You just joined the world.' })
  void agent.run(shutdown.signal)
  void shared?.run(inbox, shutdown.signal)
  void knowledge?.run(shutdown.signal, config.context!.pollSeconds * 1000)
  const run = serverConsole()
  if (knowledge && run) void knowledge.trackKills(run, shutdown.signal)
  else if (knowledge) console.warn('[knowledge] no server console password: kills are not counted')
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
