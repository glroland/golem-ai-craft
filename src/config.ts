import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { z } from 'zod'

const corner = z.strictObject({ x: z.number().int(), y: z.number().int().optional(), z: z.number().int() })
const area = z.strictObject({ min: corner, max: corner }).refine(
  ({ min, max }) => min.x <= max.x && min.z <= max.z && (min.y ?? -Infinity) <= (max.y ?? Infinity),
  'area.min must not exceed area.max',
)

const schema = z.strictObject({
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
