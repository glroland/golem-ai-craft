import { readFileSync } from 'node:fs'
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
  equipment: z.record(
    z.string().regex(/^[a-z0-9_]+$/, 'must be an item id like stone_axe'),
    z.number().int().min(1).max(2304),
  ).default({}),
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
  /** Shared context with other agents (Split Brain over MCP). Off unless present. */
  context: z.strictObject({
    url: z.url(),
    tokenEnv: z.string().default('SPLIT_BRAIN_TOKEN'), // env var holding the bearer token
    domain: z.string().default('Minecraft'),
    forum: z.string().endsWith('.forum').default('agents.forum'),
    pollSeconds: z.number().min(5).default(20),
  }).optional(),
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

const schema = fields.refine(
  ({ area, start }) => !area || !start?.position || inArea(area, start.position),
  'start.position is outside area',
)

export type Config = z.infer<typeof schema>

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze)
    Object.freeze(value)
  }
  return value
}

/** Parse once at startup. The result is frozen: the mission cannot change while the agent runs. */
export function parseConfig(source: string): Config {
  return deepFreeze(schema.parse(parse(source)))
}

export const loadConfig = (path: string): Config => parseConfig(readFileSync(path, 'utf8'))
