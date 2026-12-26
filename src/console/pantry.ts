/**
 * Keeps one chest stocked through the server console, with no agent and no model. The items are
 * made from nothing, and whatever else is in the rows it fills is overwritten. Whether it is on is kept on
 * the server's scoreboard, so it lasts past restarts of the console.
 */
import { createRequire } from 'node:module'
import { z } from 'zod'
import type { Console } from '../players.ts'

const { itemsByName } = createRequire(import.meta.url)('minecraft-data')('1.21.4')
// A name, and optionally components as /give writes them, such as "bow[enchantments={power:5}]".
const ITEM = /^([a-z0-9_]+)(?:\[([a-z0-9_:={},]+)\])?$/
const item = z.string().refine((text) => Object.hasOwn(itemsByName, ITEM.exec(text)?.[1] ?? ''), 'not an item')

export const pantryConfig = z.strictObject({
  host: z.string(),
  port: z.number().int().default(25575), // RCON
  // [x, y, z] in the overworld. A list, because Helm reads a key named "y" as "true".
  chest: z.tuple([z.number().int(), z.number().int(), z.number().int()]).nullish(),
  enabled: z.boolean().default(true), // until someone switches it on the settings screen
  intervalSeconds: z.number().positive().default(60),
  // The chest's rows of 9 slots from the top, each repeating its list to the end of the row. Rows
  // left out are not touched.
  rows: z.array(z.array(item).min(1).max(9)).min(1).max(3).default([['cooked_beef', 'cooked_chicken', 'bread']]),
})
export type PantryConfig = z.infer<typeof pantryConfig>

const WIDTH = 9
const SETTING = '#pantry golem_settings'

export function createPantry(config: PantryConfig, run: Console | undefined) {
  const { chest, rows } = config
  let problem: string | undefined = !run ? 'RCON_PASSWORD is not set.' : !chest ? 'No chest position is configured.' : undefined
  const ready = problem === undefined
  let timer: NodeJS.Timeout | undefined
  // One round or change at a time, so switching off is not overtaken by a round already running.
  let queue: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work)
    queue = result.catch(() => {})
    return result
  }

  async function enabled(): Promise<boolean> {
    if (!run) return config.enabled
    const [, reply = ''] = await run(['scoreboard objectives add golem_settings dummy', `scoreboard players get ${SETTING}`])
    const saved = / has (\d+) /.exec(reply)?.[1]
    return saved === undefined ? config.enabled : saved !== '0'
  }

  async function fill(): Promise<void> {
    const [x, y, z] = chest!
    const at = `${x} ${y} ${z}`
    const slots = rows.flatMap((items, row) => Array.from({ length: WIDTH }, (_, column) => {
      const slot = row * WIDTH + column
      const [, name, components] = ITEM.exec(items[column % items.length]!)!
      const { stackSize, maxDurability } = itemsByName[name!]
      // Only slots short of a full stack (for a tool, without an unused one), so the server is not
      // told of a change every round.
      const tests = [maxDurability ? 'damage=0' : `count=${stackSize}`, ...(components ? [components] : [])]
      const given = `minecraft:${name}${components ? `[${components}]` : ''}`
      return `execute unless items block ${at} container.${slot} minecraft:${name}[${tests}] run item replace block ${at} container.${slot} with ${given} ${stackSize}`
    }))
    // The chunk stays loaded with nobody near. "keep" only replaces a chest that is gone.
    const replies = await run!([`forceload add ${x} ${z}`, `setblock ${at} minecraft:chest keep`, ...slots])
    const failed = replies.slice(2).find((reply) => reply !== '' && !reply.startsWith('Replaced'))
    if (failed) throw new Error(failed)
  }

  const round = () => inTurn(async () => {
    if (!ready) return
    try {
      if (await enabled()) await fill()
      problem = undefined
    } catch (error) {
      const message = (error as Error).message
      if (message !== problem) console.warn(`[pantry] ${message}`)
      problem = message
    }
  })

  return {
    round,
    async status() {
      const on = await inTurn(enabled).catch(() => undefined)
      return { enabled: on ?? null, chest: chest ?? null, problem: problem ?? null }
    },
    async setEnabled(on: boolean) {
      if (!run) throw new Error('RCON_PASSWORD is not set.')
      await inTurn(() => run(['scoreboard objectives add golem_settings dummy', `scoreboard players set ${SETTING} ${on ? 1 : 0}`]))
      await round()
    },
    /** Fill now, and again after each interval, for as long as the process runs. */
    start() {
      const loop = async () => {
        await round()
        timer = setTimeout(loop, config.intervalSeconds * 1000)
      }
      void loop()
      return () => clearTimeout(timer)
    },
  }
}
export type Pantry = ReturnType<typeof createPantry>
