import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { parse } from 'yaml'
import { z } from 'zod'
import { inArea } from './area.ts'

const corner = z.strictObject({ x: z.number().int(), y: z.number().int().optional(), z: z.number().int() })
const area = z.strictObject({ min: corner, max: corner }).refine(
  ({ min, max }) => min.x <= max.x && min.z <= max.z && (min.y ?? -Infinity) <= (max.y ?? Infinity),
  'area.min must not exceed area.max',
)

/** Applied through the server console each time the agent joins. */
const start = z.strictObject({
  position: z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() }).optional(),
  /** Instead of position: somewhere on the surface within 16 blocks, such as in a village. */
  near: z.strictObject({ x: z.number().int(), z: z.number().int() }).optional(),
  equipment: z.record(
    z.string().regex(/^[a-z0-9_]+$/, 'must be an item id like stone_axe'),
    z.number().int().min(1).max(2304),
  ).default({}),
})

/** What to do when the agent cannot walk anywhere. Needs the server console. */
const rescue = z.strictObject({
  enabled: z.boolean().default(true),
  /** Walks to this many different places must fail from one spot. */
  afterFailures: z.number().int().min(2).default(3),
  /** Where to go, in the overworld. Default: start.position, else the nearest village, else an online operator. */
  home: z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() }).optional(),
})

/** How other players see the agent. Applied through the server console; needs the LibsDisguises plugin. */
const appearance = z.strictObject({
  disguise: z.string().regex(/^[a-z_]+$/, 'must be a mob type like wolf'),
})

/** Tool calls run by code, without the model, when there is no one to work for. */
const idle = z.strictObject({
  /** away: nobody in "watch" is online. waiting: the model called wait_for_players. */
  when: z.array(z.enum(['away', 'waiting'])).min(1).default(['away', 'waiting']),
  watch: z.array(z.string()).optional(), // default: chat.operators, or anyone if that is empty
  everySeconds: z.number().min(5).default(30),
  checkInMinutes: z.number().positive().optional(), // a model turn now and then while away
  tasks: z.array(z.strictObject({ tool: z.string(), args: z.record(z.string(), z.unknown()).default({}) })).min(1),
})

/** Planned building, placed through the server console. Off unless present. */
const build = z.strictObject({
  maxBlocks: z.number().int().min(1).max(50_000).default(8000),
  /** How far a block may be from its plan's origin, on each axis. */
  maxSize: z.number().int().min(8).max(128).default(64),
  blocksPerSecond: z.number().int().min(1).max(50).default(8),
})

/** A web page showing what the agent sees. Off unless present, here or as VIEWER_PORT. */
const viewer = z.strictObject({
  port: z.number().int().min(1).max(65535).default(3007),
  firstPerson: z.boolean().default(false),
  viewDistance: z.number().int().min(1).max(12).default(6), // chunks
  /** Chat for the web console. Whoever reaches it instructs the agent; off unless set. */
  chatPort: z.number().int().min(1).max(65535).optional(), // or CHAT_PORT
})

/** Environment variables that replace settings in the mission file's "context" block. */
const CONTEXT_ENV = {
  SPLIT_BRAIN_URL: 'url',
  SPLIT_BRAIN_AGENT: 'agent',
  SPLIT_BRAIN_SECRET_FILE: 'secretFile',
  KEYCLOAK_URL: 'keycloakUrl',
  KEYCLOAK_REALM: 'keycloakRealm',
}

/** Shared context with other agents (Split Brain over MCP). */
const context = z.strictObject({
  url: z.url().default('https://evolved.home.glroland.com/split-brain'), // base or MCP URL
  keycloakUrl: z.url().default('https://evolved.home.glroland.com/sso').refine(
    (url) => /^(https:|http:\/\/(127\.0\.0\.1|localhost)[:/])/.test(url),
    'must be https: the client secret is sent to it',
  ),
  keycloakRealm: z.string().default('home.glroland.com'),
  agent: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'must be an agent name like golem-dev').default('golem-dev'),
  secretFile: z.string().optional(), // default: ~/.config/split-brain/<agent>.secret
  domain: z.string().default('Minecraft'),
  forum: z.string().endsWith('.forum').default('agents.forum'),
  pollSeconds: z.number().min(5).default(20),
}).transform((c) => {
  const base = c.url.replace(/\/+$/, '')
  return {
    ...c,
    url: base.endsWith('/mcp') ? base : `${base}/mcp`,
    secretFile: (c.secretFile ?? `~/.config/split-brain/${c.agent}.secret`).replace(/^~(?=\/)/, homedir()),
  }
})

const fields = z.strictObject({
  name: z.string().regex(/^\w{3,16}$/, 'must be a valid Minecraft username'),
  mission: z.string().trim().min(1),
  server: z.strictObject({
    host: z.string().default('localhost'),
    port: z.number().int().default(25565),
    version: z.string().optional(),
    auth: z.enum(['offline', 'microsoft']).default('offline'),
  }).prefault({}),
  llm: z.strictObject({
    baseURL: z.url(),
    model: z.string().refine((m) => m !== 'CHANGE_ME', 'set llm.model to a real model id'),
    apiKeyEnv: z.string().optional(), // no key is sent unless named
    temperature: z.number().optional(),
    extraBody: z.record(z.string(), z.unknown()).default({}),
  }),
  chat: z.strictObject({
    operators: z.array(z.string()).default([]),
    respondTo: z.enum(['all', 'mention']).default('all'),
  }).prefault({}),
  /** passive waits to be asked, active works on the mission, wanderer also keeps exploring. */
  behavior: z.enum(['passive', 'active', 'wanderer']).default('active'),
  /** The box the agent stays in. Unlimited unless present. */
  area: area.optional(),
  start: start.optional(),
  appearance: appearance.optional(),
  rescue: rescue.prefault({}),
  build: build.optional(),
  /** The server console, for "start", "appearance", teleports and mine records. The password is read from the named env var. */
  rcon: z.strictObject({
    host: z.string().optional(), // default: server.host
    port: z.number().int().default(25575),
    passwordEnv: z.string().default('RCON_PASSWORD'),
  }).prefault({}),
  idle: idle.optional(),
  autonomy: z.strictObject({
    enabled: z.boolean().default(true),
    idleSeconds: z.number().positive().default(15),
  }).prefault({}),
  context: context.optional(), // off unless present
  viewer: viewer.optional(),
  movement: z.strictObject({
    allowDigging: z.boolean().default(false),
    allowPlacing: z.boolean().default(false),
  }).prefault({}),
  limits: z.strictObject({
    maxStepsPerTurn: z.number().int().positive().default(12),
    historyChars: z.number().int().positive().default(60_000),
    actionTimeoutSeconds: z.number().positive().default(90),
  }).prefault({}),
})

const schema = fields
  .refine(({ start }) => !start?.position || !start.near, 'give start.position or start.near, not both')
  .refine(
    ({ area, start }) => !area || !start?.near || inArea(area, { ...start.near, y: area.min.y ?? area.max.y ?? 0 }),
    'start.near is outside area',
  )
  .refine(
    ({ area, start }) => !area || !start?.position || inArea(area, start.position),
    'start.position is outside area',
  )
  .refine(({ area, rescue }) => !area || !rescue.home || inArea(area, rescue.home), 'rescue.home is outside area')

export type Config = z.infer<typeof schema>

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze)
    Object.freeze(value)
  }
  return value
}

type Env = Record<string, string | undefined>

/**
 * Parse once at startup. The result is frozen: the mission cannot change while the agent runs.
 * "env" can replace shared context and viewer settings; it is applied before validation.
 */
export function parseConfig(source: string, env: Env = {}): Config {
  const raw = parse(source)
  if (raw?.context) {
    for (const [name, key] of Object.entries(CONTEXT_ENV)) if (env[name]) raw.context[key] = env[name]
  }
  // Set by the container deployments, so that older images just ignore it.
  if (raw && env.VIEWER_PORT) raw.viewer = { ...raw.viewer, port: Number(env.VIEWER_PORT) }
  if (raw && env.CHAT_PORT) raw.viewer = { ...raw.viewer, chatPort: Number(env.CHAT_PORT) }
  return deepFreeze(schema.parse(raw))
}

export const loadConfig = (path: string): Config => parseConfig(readFileSync(path, 'utf8'), process.env)
