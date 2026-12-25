/**
 * Planned building. The model describes a build as data (stages of shapes); code checks it, keeps
 * it in Split Brain with a log of who asked for what, and places it through the server console.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import type { Bot } from 'mineflayer'
import pathfinderPkg from 'mineflayer-pathfinder'
import { Vec3 } from 'vec3'
import { z } from 'zod'
import { isTree } from './actions.ts'
import { describeArea, inArea, type Area } from './area.ts'
import type { Config } from './config.ts'
import { oneLine, parse, render, upsert, type Documents } from './knowledge.ts'
import { NATURAL } from './mine.ts'
import type { Console } from './players.ts'
import { defineTool, type Tool } from './tools.ts'

const { goals } = pathfinderPkg

type Limits = NonNullable<Config['build']>
type Walk = (goal: InstanceType<typeof goals.Goal>, signal: AbortSignal) => Promise<void>

const PLANS_KEPT = 20
/** Return with a result before the action timeout would discard it. */
const BUDGET_MS = 45_000

const triple = z.array(z.number().int()).length(3)
const shape = z.object({
  shape: z.enum(['box', 'hollow_box', 'walls', 'line', 'pyramid', 'cylinder', 'sphere', 'dome']),
  block: z.string().describe('block id such as stone_bricks, or air to carve'),
  states: z.record(z.string(), z.string()).optional().describe('such as {"facing":"north"}'),
  from: triple.describe('a corner or line end; the center for cylinder (of its base), sphere and dome'),
  to: triple.optional().describe('the opposite corner or other end'),
  radius: z.number().int().min(0).max(64).optional(),
  height: z.number().int().min(1).max(64).optional().describe('cylinder only'),
  hollow: z.boolean().optional().describe('cylinder, sphere, dome, pyramid'),
  repeat: z.object({ times: z.number().int().min(2).max(32), offset: triple }).optional()
    .describe('copies, each moved by offset, for pillars, windows or battlements'),
})
const stages = z.array(z.object({ name: z.string().min(1).max(60), shapes: z.array(shape).min(1).max(60) })).min(1).max(12)
const storedPlan = z.object({
  name: z.string(),
  purpose: z.string(),
  origin: triple,
  dimension: z.string(),
  request: z.number().int().optional(),
  stages,
  /** How many of the ordered blocks have been dealt with, and how many of those were in the way. */
  done: z.number().int(),
  skipped: z.number().int(),
  total: z.number().int(),
})

type Shape = z.infer<typeof shape>
export type Plan = z.infer<typeof storedPlan>
export type Cell = { x: number; y: number; z: number; block: string; states: Record<string, string>; stage: number }

/** Never placed: they grief, run commands or cannot be taken back. */
const FORBIDDEN = /command_block|^(structure_block|structure_void|jigsaw|tnt|lava|fire|soul_fire|bedrock|barrier|light|spawner|trial_spawner|vault|end_portal|end_portal_frame|end_gateway|nether_portal|respawn_anchor|dragon_egg|reinforced_deepslate)$|infested_/
/** Blocks that need something to hold on to, placed after the rest of their stage. */
const ATTACHED = /torch|door|ladder|lantern|_sign|_button|lever|carpet|pressure_plate|_bed$|banner|vine|chain|candle|rail$/
const PLANTS = /^(short_grass|tall_grass|fern|large_fern|dead_bush|bush|firefly_bush|leaf_litter|wildflowers|pink_petals|short_dry_grass|tall_dry_grass|snow|water|seagrass|tall_seagrass|dandelion|poppy|blue_orchid|allium|azure_bluet|\w+_tulip|oxeye_daisy|cornflower|lily_of_the_valley|sunflower|lilac|rose_bush|peony|sugar_cane)$/
const AIR = /^(air|cave_air|void_air)$/
const BEHIND: Record<string, [number, number]> = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }

const spot = (c: { x: number; y: number; z: number }) => `(${c.x}, ${c.y}, ${c.z})`
const key = (x: number, y: number, z: number) => `${x},${y},${z}`

/** Every position a shape covers, relative to the plan's origin. */
function* cover(s: Shape, maxSize: number): Generator<[number, number, number]> {
  const [fx, fy, fz] = s.from as [number, number, number]
  const within = (v: number[]) => {
    if (v.some((n) => Math.abs(n) > maxSize)) throw new Error(`a ${s.shape} goes more than ${maxSize} blocks from the origin`)
  }
  within(s.from)
  if (s.shape === 'cylinder' || s.shape === 'sphere' || s.shape === 'dome') {
    const r = s.radius
    if (r === undefined) throw new Error(`a ${s.shape} needs "radius"`)
    const height = s.height ?? 1
    within([fx - r, fx + r, fz - r, fz + r, ...(s.shape === 'cylinder' ? [fy + height - 1] : [fy - r, fy + r])])
    const [low, high] = s.shape === 'cylinder' ? [0, height - 1] : [s.shape === 'dome' ? 0 : -r, r]
    for (let dy = low; dy <= high; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
          const d = Math.hypot(dx, dz, s.shape === 'cylinder' ? 0 : dy)
          if (d <= r + 0.5 && (!s.hollow || d > r - 0.5)) yield [fx + dx, fy + dy, fz + dz]
        }
      }
    }
    return
  }
  if (!s.to) throw new Error(`a ${s.shape} needs "to"`)
  within(s.to)
  const [tx, ty, tz] = s.to as [number, number, number]
  if (s.shape === 'line') {
    const steps = Math.max(Math.abs(tx - fx), Math.abs(ty - fy), Math.abs(tz - fz))
    for (let i = 0; i <= steps; i++) {
      const along = (a: number, b: number) => Math.round(a + (steps ? ((b - a) * i) / steps : 0))
      yield [along(fx, tx), along(fy, ty), along(fz, tz)]
    }
    return
  }
  const [x0, x1, y0, y1, z0, z1] = [fx, tx, fy, ty, fz, tz].map((_, i, v) => (i % 2 ? Math.max : Math.min)(v[i - (i % 2)]!, v[i - (i % 2) + 1]!)) as [number, number, number, number, number, number]
  if (s.shape === 'pyramid') {
    // Layers on the base, each one block smaller all round, as for a roof.
    for (let i = 0; x0 + i <= x1 - i && z0 + i <= z1 - i; i++) {
      within([y0 + i])
      for (let x = x0 + i; x <= x1 - i; x++) {
        for (let z = z0 + i; z <= z1 - i; z++) {
          if (!s.hollow || x === x0 + i || x === x1 - i || z === z0 + i || z === z1 - i) yield [x, y0 + i, z]
        }
      }
    }
    return
  }
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      for (let z = z0; z <= z1; z++) {
        const side = x === x0 || x === x1 || z === z0 || z === z1
        if (s.shape === 'walls' && !side) continue
        if (s.shape === 'hollow_box' && !side && y !== y0 && y !== y1) continue
        yield [x, y, z]
      }
    }
  }
}

/**
 * The blocks a plan amounts to, in building order. Block ids and states are checked against the game
 * data here, so nothing else can reach a console command, even from a hand-edited document.
 */
export function compile(plan: Pick<Plan, 'origin' | 'stages'>, registry: Bot['registry'], limits: Limits): Cell[] {
  const cells = new Map<string, Cell>()
  const [ox, oy, oz] = plan.origin as [number, number, number]
  let work = 0
  const put = (cell: Cell) => {
    cells.set(key(cell.x, cell.y, cell.z), cell)
    if (cells.size > limits.maxBlocks || ++work > limits.maxBlocks * 8) {
      throw new Error(`the plan is over ${limits.maxBlocks} blocks; make it smaller or split it into several plans`)
    }
  }
  plan.stages.forEach(({ shapes }, stage) => {
    for (const s of shapes) {
      const name = s.block.replace(/^minecraft:/, '')
      const block = registry.blocksByName[name]
      if (!block) throw new Error(`unknown block "${s.block}"`)
      if (FORBIDDEN.test(name)) throw new Error(`${name} may not be used in a build`)
      const states = s.states ?? {}
      for (const [state, value] of Object.entries(states)) {
        const known = (block.states ?? []).find((p) => p.name === state)
        const values = known?.values?.map(String)
          ?? (known?.type === 'bool' ? ['true', 'false'] : Array.from({ length: known?.num_values ?? 0 }, (_, i) => String(i)))
        if (!values.includes(value)) {
          throw new Error(`${name} has no state ${state}=${value}${known ? `; use one of ${values.join(', ')}` : ''}`)
        }
      }
      const { times, offset: [rx, ry, rz] } = s.repeat ?? { times: 1, offset: [0, 0, 0] }
      for (let copy = 0; copy < times; copy++) {
        for (const [x, y, z] of cover(s, limits.maxSize)) {
          const at = [x + copy * rx!, y + copy * ry!, z + copy * rz!] as const
          if (at.some((n) => Math.abs(n) > limits.maxSize)) throw new Error(`a repeat goes more than ${limits.maxSize} blocks from the origin`)
          const cell = { x: ox + at[0], y: oy + at[1], z: oz + at[2], block: name, states, stage }
          // Doors and beds are two blocks; one alone would break.
          if (name.endsWith('_door') && !states.half) {
            put({ ...cell, states: { ...states, half: 'lower' } })
            put({ ...cell, y: cell.y + 1, states: { ...states, half: 'upper' } })
          } else if (name.endsWith('_bed') && !states.part) {
            const [dx, dz] = BEHIND[states.facing ?? 'north']!
            put({ ...cell, states: { facing: 'north', ...states, part: 'foot' } })
            put({ ...cell, x: cell.x + dx, z: cell.z + dz, states: { facing: 'north', ...states, part: 'head' } })
          } else put(cell)
        }
      }
    }
  })
  const rank = (c: Cell) => Number(ATTACHED.test(c.block))
  return [...cells.values()].sort((a, b) => a.stage - b.stage || rank(a) - rank(b) || a.y - b.y || a.x - b.x || a.z - b.z)
}

/** Without shared context: forgotten on restart. */
export function memoryDocuments(): Documents & { bodies: Map<string, string> } {
  const bodies = new Map<string, string>()
  return {
    bodies,
    read: async (path) => bodies.get(path),
    write: async (path, _, change) => {
      const body = change(bodies.get(path))
      if (body !== undefined) bodies.set(path, body)
    },
  }
}

const progress = (p: Plan) =>
  p.done >= p.total ? `finished${p.skipped ? `, ${p.skipped} blocks were in the way` : ''}` : `${p.done}/${p.total} blocks`

function renderPlans(name: string, plans: Plan[]): string {
  const summaries = plans.map((p) => [
    `## ${p.name}: ${progress(p)}`,
    `${oneLine(p.purpose, 500)}\n\nOrigin ${p.origin.join(', ')} in ${p.dimension}.${p.request ? ` Request #${p.request}.` : ''}`,
    p.stages.map((s, i) => `${i + 1}. ${oneLine(s.name)}`).join('\n'),
  ].join('\n\n'))
  return [`# Build plans of ${name}`, 'Kept by the agent. The block at the end is what it builds from.', ...summaries,
    `\`\`\`json\n${JSON.stringify(plans)}\n\`\`\``].join('\n\n') + '\n'
}

function parsePlans(body: string | undefined): Plan[] {
  const json = body?.match(/```json\n([\s\S]*?)\n```\s*$/)?.[1]
  if (body !== undefined && !json) throw new Error('the plans document has lost its data block; a person must restore it')
  return json ? z.array(storedPlan).parse(JSON.parse(json)) : []
}

export class Builder {
  private plans: Plan[] = []
  private open: string[] = []
  private current: string | undefined
  private bot: Bot
  private run: Console
  private name: string
  private limits: Limits
  private area: Area | undefined
  private documents: Documents

  constructor(deps: { bot: Bot; run: Console; name: string; limits: Limits; area?: Area | undefined; documents: Documents }) {
    this.bot = deps.bot
    this.run = deps.run
    this.name = deps.name
    this.limits = deps.limits
    this.area = deps.area
    this.documents = deps.documents
  }

  private path(kind: 'plans' | 'requests'): string {
    return `fleet/builds/${this.name}-${kind}.md`
  }

  async load(): Promise<void> {
    this.plans = parsePlans(await this.documents.read(this.path('plans')))
    this.noteOpen(await this.documents.read(this.path('requests')) ?? '')
  }

  describe(): string {
    const plans = this.plans
      .filter((p) => p.done < p.total || p.name === this.current)
      .map((p) => `"${p.name}" ${progress(p)}${p.request ? ` (request #${p.request})` : ''}`)
    const finished = this.plans.filter((p) => p.done >= p.total).map((p) => p.name)
    return [
      `build plans: ${plans.join(', ') || 'none in progress'}`,
      ...(finished.length ? [`finished builds: ${finished.join(', ')}`] : []),
      ...(this.open.length ? [`open build requests: ${this.open.join(' | ')}`] : []),
    ].join('; ')
  }

  private noteOpen(body: string): void {
    this.open = [...parse(body).sections].filter(([, lines]) => !lines.includes('- finished'))
      .slice(-5).map(([heading, lines]) => `${heading}: ${oneLine(lines[0]?.split(' asked: ')[1] ?? '', 120)}`)
  }

  private async editRequests(change: (sections: Map<string, string[]>) => void): Promise<void> {
    const title = `Build requests to ${this.name}`
    await this.documents.write(this.path('requests'), title, (body) => {
      const parsed = parse(body ?? `# ${title}\n\nWhat players and agents asked to have built, and how it went.`)
      change(parsed.sections)
      const next = render(parsed)
      this.noteOpen(next)
      return next
    })
  }

  private heading(sections: Map<string, string[]>, id: number): string {
    const found = [...sections.keys()].find((h) => h.startsWith(`#${id} `))
    if (!found) throw new Error(`there is no request #${id}`)
    return found
  }

  async logRequest(from: string, request: string): Promise<string> {
    const what = oneLine(request, 500)
    let reply = ''
    await this.editRequests((sections) => {
      // Old messages are delivered again after a restart.
      const same = [...sections].find(([h, lines]) => h.endsWith(` from ${from}`) && lines[0]?.endsWith(` asked: ${what}`))
      if (same) return void (reply = `Already logged as request ${same[0]}.`)
      const id = 1 + Math.max(0, ...[...sections.keys()].map((h) => Number(h.match(/^#(\d+)/)?.[1] ?? 0)))
      sections.set(`#${id} from ${from}`, [`- ${now()} asked: ${what}`])
      reply = `Logged as request #${id}.`
    })
    return reply
  }

  async logProgress(id: number, from: string, note: string): Promise<string> {
    await this.editRequests((sections) => {
      const heading = this.heading(sections, id)
      sections.set(heading, [...sections.get(heading)!, `- ${now()} ${from} reported: ${oneLine(note, 500)}`])
    })
    return 'Logged.'
  }

  /** Every block of this agent's plans in this dimension, to tell its own work from others'. */
  private own(): Set<string> {
    return new Set(this.plans.filter((p) => p.dimension === this.bot.game.dimension)
      .flatMap((p) => compile(p, this.bot.registry, this.limits).map((c) => `${key(c.x, c.y, c.z)} ${c.block}`)))
  }

  private replaceable(at: Vec3, name: string, own: Set<string>): boolean {
    if (AIR.test(name) || NATURAL.test(name) || PLANTS.test(name)) return true
    if (name.endsWith('_leaves')) return this.bot.blockAt(at)?.getProperties().persistent === false
    if (name.endsWith('_log')) return isTree(this.bot, at)
    // Something this agent put there itself, under this or an earlier plan.
    return own.has(`${key(at.x, at.y, at.z)} ${name}`)
  }

  private matches(cell: Cell, block: { name: string; getProperties(): object }): boolean {
    if (cell.block === 'air') return AIR.test(block.name)
    const has = block.getProperties() as Record<string, unknown>
    return block.name === cell.block && Object.entries(cell.states).every(([k, v]) => String(has[k]) === v)
  }

  async plan(input: { name: string; purpose: string; origin?: number[] | undefined; request?: number | undefined; stages: Plan['stages'] }): Promise<string> {
    const here = this.bot.entity.position.floored()
    const draft = { origin: input.origin ?? [here.x, here.y, here.z], stages: input.stages }
    const cells = compile(draft, this.bot.registry, this.limits)
    const outside = cells.find((c) => !inArea(this.area, c))
    if (outside) throw new Error(`${spot(outside)} is outside your area (${describeArea(this.area!)})`)
    const taken: string[] = []
    const own = this.own()
    for (const cell of cells) {
      const at = new Vec3(cell.x, cell.y, cell.z)
      const block = this.bot.blockAt(at)
      if (block && !this.matches(cell, block) && !this.replaceable(at, block.name, own)) taken.push(`${block.name} ${spot(cell)}`)
      if (taken.length >= 5) break
    }
    if (taken.length) throw new Error(`something is already built there (${taken.join(', ')}); choose another origin`)

    const plan: Plan = {
      ...draft, name: input.name, purpose: input.purpose, dimension: this.bot.game.dimension,
      ...(input.request !== undefined && { request: input.request }), done: 0, skipped: 0, total: cells.length,
    }
    if (plan.request !== undefined) this.heading(parse(await this.documents.read(this.path('requests')) ?? '').sections, plan.request)
    await this.documents.write(this.path('plans'), `Build plans of ${this.name}`, (body) => {
      const plans = parsePlans(body)
      const old = plans.findIndex((p) => p.name === plan.name)
      // What was built from a plan is only known to be ours while the plan is kept.
      if (old >= 0 && plans[old]!.done) throw new Error(`"${plan.name}" is already being built; give the new plan another name`)
      if (old >= 0) plans.splice(old, 1)
      if (plans.length >= PLANS_KEPT) throw new Error(`there are already ${PLANS_KEPT} plans; a person must clear out old ones`)
      plans.push(plan)
      this.plans = plans
      return renderPlans(this.name, plans)
    })
    this.current = plan.name
    await this.noteProgress(plan)
    const size = (['x', 'y', 'z'] as const).map((axis) => `${axis} ${Math.min(...cells.map((c) => c[axis]))} to ${Math.max(...cells.map((c) => c[axis]))}`)
    return `Saved plan "${plan.name}": ${cells.length} blocks, ${size.join(', ')}. Call build to start.`
  }

  private async save(plan: Plan): Promise<void> {
    await this.documents.write(this.path('plans'), `Build plans of ${this.name}`, (body) => {
      const plans = parsePlans(body).map((p) => (p.name === plan.name ? { ...p, done: plan.done, skipped: plan.skipped, total: plan.total } : p))
      this.plans = plans
      return renderPlans(this.name, plans)
    })
    await this.noteProgress(plan)
  }

  /** Keep the request log up to date. The blocks are placed either way, so a failure is only logged. */
  private async noteProgress(plan: Plan): Promise<void> {
    if (plan.request === undefined) return
    await this.editRequests((sections) => {
      const heading = this.heading(sections, plan.request!)
      upsert(sections, heading, `- plan "${plan.name}"`, () => `- plan "${plan.name}": ${progress(plan)}`)
      // A request may take several plans.
      const unfinished = this.plans.some((p) => p.request === plan.request && p.done < p.total)
      upsert(sections, heading, '- finished', () => (unfinished ? undefined : '- finished'))
    }).catch((error) => console.warn(`[build] could not log progress: ${(error as Error).message}`))
  }

  private command(cell: Cell): string {
    const states = Object.entries(cell.states).map(([k, v]) => `${k}=${v}`).join(',')
    return `execute in minecraft:${this.bot.game.dimension} run setblock ${cell.x} ${cell.y} ${cell.z} minecraft:${cell.block}${states && `[${states}]`}`
  }

  /** Whether a player, or the agent itself, is where a block is about to go. */
  private occupant(cell: Cell): string | undefined {
    if (cell.block === 'air') return
    return Object.values(this.bot.players).find((player) => {
      const p = player.entity?.position.floored()
      return p && p.x === cell.x && p.z === cell.z && (cell.y === p.y || cell.y === p.y + 1)
    })?.username
  }

  /** Place the next part of a plan. A finished plan is gone over again, repairing what is missing. */
  async build(name: string | undefined, walk: Walk, signal: AbortSignal): Promise<string> {
    await this.load()
    const plan = name ? this.plans.find((p) => p.name === name) : this.plans.find((p) => p.done < p.total)
    if (!plan) throw new Error(name ? `there is no plan "${name}"` : 'there is no unfinished plan; make one with plan_build')
    if (plan.dimension !== this.bot.game.dimension) throw new Error(`"${plan.name}" is in ${plan.dimension}`)
    this.current = plan.name
    const cells = compile(plan, this.bot.registry, this.limits)
    plan.total = cells.length
    if (plan.done >= plan.total) Object.assign(plan, { done: 0, skipped: 0 })

    // Watch from just outside the footprint, where the world around the site is loaded.
    const corner = { x: Math.min(...cells.map((c) => c.x)) - 3, z: Math.min(...cells.map((c) => c.z)) - 3 }
    const goTo = async (x: number, z: number, range: number) => {
      await walk(new goals.GoalNearXZ(x, z, range), signal).catch(() => signal.throwIfAborted())
    }
    const me = () => this.bot.entity.position
    if (Math.hypot(me().x - corner.x, me().z - corner.z) > 24) await goTo(corner.x, corner.z, 4)

    const began = Date.now()
    const own = this.own()
    let batch: Cell[] = []
    let placed = 0
    let why = ''
    let moved = false
    const flush = async () => {
      if (!batch.length) return
      const replies = await this.run(batch.map((c) => this.command(c)))
      const refused = replies.find((r) => r && !/^(Changed the block|Could not set the block)/.test(r))
      if (refused) throw new Error(`the server refused: ${refused}`)
      plan.done += batch.length
      placed += batch.length
      batch = []
    }
    try {
      for (let i = plan.done; i < cells.length && Date.now() - began < BUDGET_MS; i++) {
        signal.throwIfAborted()
        const cell = cells[i]!
        const at = new Vec3(cell.x, cell.y, cell.z)
        let block = this.bot.blockAt(at)
        if (!block) {
          await flush()
          await goTo(cell.x, cell.z, 24)
          block = this.bot.blockAt(at)
          if (!block) throw new Error(`cannot see ${spot(cell)}; walk closer to the site`)
        }
        const inTheWay = !this.matches(cell, block) && !this.replaceable(at, block.name, own)
        if (this.matches(cell, block) || inTheWay) {
          await flush()
          plan.done++
          if (inTheWay) plan.skipped++
          continue
        }
        let who = this.occupant(cell)
        if (who === this.bot.username && !moved) {
          moved = true
          await flush()
          await goTo(corner.x, corner.z, 1)
          who = this.occupant(cell)
        }
        if (who) throw new Error(`${who === this.bot.username ? 'I am' : `${who} is`} standing where ${cell.block} goes, at ${spot(cell)}`)
        batch.push(cell)
        if (batch.length >= this.limits.blocksPerSecond) {
          await flush()
          void this.bot.lookAt(at)
          await sleep(1000, undefined, { signal })
        }
      }
      await flush()
    } catch (error) {
      signal.throwIfAborted()
      why = (error as Error).message
    } finally {
      await this.save(plan)
    }
    if (why && !placed) throw new Error(why)
    const stage = plan.done < cells.length ? ` Now on stage ${cells[plan.done]!.stage + 1}/${plan.stages.length}: ${plan.stages[cells[plan.done]!.stage]!.name}.` : ''
    return [`"${plan.name}": placed ${placed}, ${progress(plan)}.${stage}`, why].filter(Boolean).join(' ')
  }

  tools(walk: Walk): Tool[] {
    return [
      defineTool({
        name: 'plan_build',
        description: 'Design a build and save it. Nothing is placed until you call build.',
        input: z.object({
          name: z.string().regex(/^[a-z0-9][a-z0-9 -]{0,39}$/, 'use a short lowercase name'),
          purpose: z.string().min(1).max(500).describe('what it is and how it should look'),
          origin: triple.optional().describe('world coordinates at ground level; default: where you stand'),
          request: z.number().int().optional().describe('id from log_request, when someone asked for this'),
          stages,
        }),
        run: (input) => this.plan(input),
      }),
      defineTool({
        name: 'build',
        description: 'Place the next part of a saved plan (default: the oldest unfinished one). Call again until finished.',
        input: z.object({ plan: z.string().optional() }),
        run: ({ plan }, signal) => this.build(plan, walk, signal),
      }),
      defineTool({
        name: 'read_build_log',
        description: 'Read your saved plans or the log of build requests and their progress.',
        input: z.object({ log: z.enum(['plans', 'requests']) }),
        run: async ({ log }) => {
          const body = await this.documents.read(this.path(log))
          return body?.replace(/```json[\s\S]*$/, '').slice(0, 6000) ?? 'Nothing recorded yet.'
        },
      }),
      defineTool({
        name: 'log_request',
        description: 'Record that a player or another agent asked you to build something.',
        input: z.object({ from: z.string().regex(/^\w{1,16}$/), request: z.string().min(1).max(500) }),
        run: ({ from, request }) => this.logRequest(from, request),
      }),
      defineTool({
        name: 'log_progress',
        description: 'Record what a player or another agent reports about a build request: work done, materials, changes.',
        input: z.object({ request: z.number().int(), from: z.string().regex(/^\w{1,16}$/), note: z.string().min(1).max(500) }),
        run: ({ request, from, note }) => this.logProgress(request, from, note),
      }),
    ]
  }
}

const now = () => `${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`
