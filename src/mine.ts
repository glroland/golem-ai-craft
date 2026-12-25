import type { Bot } from 'mineflayer'
import pathfinderPkg from 'mineflayer-pathfinder'
import type { Block } from 'prismarine-block'
import { Vec3 } from 'vec3'
import { describeArea, inArea, type Area } from './area.ts'

const { goals } = pathfinderPkg

const DIRECTIONS = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] } as const
export type Direction = keyof typeof DIRECTIONS

/** An agent's one mine: where it starts, which way it goes and how far it has been dug. */
export interface Mine { x: number; y: number; z: number; dir: Direction; done: number }

/** Kept to half the spacing between mines, so that neighbors' branches don't run into each other. */
const MAX_BRANCH = 8
const SPACING = 16

/** Ground the mine may be dug through. Anything else is taken to be built by someone. */
export const NATURAL = /^(stone|deepslate|tuff|andesite|diorite|granite|calcite|dripstone_block|dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium|mud|clay|gravel|sand|red_sand|sandstone|red_sandstone|terracotta|netherrack|basalt|blackstone|end_stone|snow_block|[a-z_]+_ore)$/
const FLUID = /^(water|lava)$/
const SIDES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map(([x, y, z]) => new Vec3(x!, y!, z!))

const where = (p: { x: number; y: number; z: number }) => `${p.x} ${p.y} ${p.z}`

type Cell = { from: Vec3; feet: Vec3; clear: Vec3[] }

/** A repeatable random number generator (mulberry32): the same entrance gives the same mine. */
function random({ x, y, z, dir }: Mine) {
  let seed = [...`${x},${y},${z},${dir}`].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261)
  return (min: number, max: number) => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t)
    return min + Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * (max - min + 1))
  }
}

/**
 * Every step of a mine, in digging order: a staircase with the odd landing, then a main tunnel with
 * branches. Depth, spacing and branches vary from mine to mine, within limits that keep it compact.
 * It is worked out from the entrance alone, so a restarted agent carries on with the same mine.
 */
export function plan(mine: Mine): Cell[] {
  const roll = random(mine)
  const [dx, dz] = DIRECTIONS[mine.dir]
  const ahead = new Vec3(dx, 0, dz)
  const cells: Cell[] = []
  const add = (from: Vec3, step: Vec3, height: number) => {
    const feet = from.plus(step)
    cells.push({ from, feet, clear: Array.from({ length: height }, (_, i) => feet.offset(0, i, 0)) })
    return feet
  }

  let at = new Vec3(mine.x, mine.y, mine.z)
  const depth = roll(16, 24)
  for (let down = 0; down < depth; ) {
    const landing = down >= 3 && roll(1, 6) === 1
    // Three high, so there is headroom to jump back up.
    at = add(at, landing ? ahead : ahead.offset(0, -1, 0), 3)
    if (!landing) down++
  }
  const sides = [new Vec3(dz, 0, -dx), new Vec3(-dz, 0, dx)]
  for (let section = 0; section < 8; section++) {
    // At least four apart, leaving three blocks of rock between branches.
    for (let n = roll(4, 6); n > 0; n--) at = add(at, ahead, 2)
    const first = roll(0, 1)
    for (const [i, side] of [sides[first]!, sides[1 - first]!].entries()) {
      // Now and then a junction has only one branch.
      if (i === 1 && roll(1, 5) === 1) continue
      let end = at
      for (let n = roll(4, MAX_BRANCH); n > 0; n--) end = add(end, side, 2)
    }
  }
  return cells
}

/** Where mines are recorded, keyed by agent name. */
export interface MineStore {
  load(): Promise<Record<string, Mine>>
  save(name: string, mine: Mine): Promise<void>
}

/** Kept in the world's own command storage, so it survives restarts and every agent can see it. */
export function consoleStore(run: (commands: string[]) => Promise<string[]>): MineStore {
  return {
    async load() {
      const [reply = ''] = await run(['data get storage golem:mines'])
      const entry = /(\w+): \{([^{}]*)\}/g
      return Object.fromEntries([...reply.matchAll(entry)].map(([, name, body]) => {
        const fields = Object.fromEntries([...body!.matchAll(/(\w+): "?(-?\w+)"?/g)].map((m) => [m[1]!, m[2]!]))
        const { x, y, z, dir, done } = fields
        return [name!, { x: Number(x), y: Number(y), z: Number(z), dir: dir as Direction, done: Number(done) }]
      }))
    },
    async save(name, { x, y, z, dir, done }) {
      await run([`data modify storage golem:mines ${name} set value {x:${x},y:${y},z:${z},dir:"${dir}",done:${done}}`])
    },
  }
}

/** Without the server console: forgotten on restart and unknown to other agents. */
export function memoryStore(): MineStore {
  const mines: Record<string, Mine> = {}
  return { load: async () => ({ ...mines }), save: async (name, mine) => void (mines[name] = { ...mine }) }
}

type Walk = (goal: InstanceType<typeof goals.Goal>, signal: AbortSignal) => Promise<void>

/** Told of a mine that was opened or dug further, with the blocks just taken. */
type OnDig = (mine: Mine, got: Map<string, number>) => void

export class MineShaft {
  private mine: Mine | undefined
  private bot: Bot
  private name: string
  private store: MineStore
  private area: Area | undefined
  private announce: (text: string) => void
  private record: OnDig

  constructor(deps: { bot: Bot; name: string; store: MineStore; area?: Area | undefined; announce: (text: string) => void; record?: OnDig }) {
    this.bot = deps.bot
    this.name = deps.name
    this.store = deps.store
    this.area = deps.area
    this.announce = deps.announce
    this.record = deps.record ?? (() => {})
  }

  describe(): string {
    if (!this.mine) return 'no mine yet'
    return `mine entrance ${where(this.mine)}, heading ${this.mine.dir}, ${this.mine.done}/${plan(this.mine).length} dug`
  }

  async load(): Promise<void> {
    this.mine = (await this.store.load())[this.name]
  }

  /** Start a new mine at "entrance" and tell everyone. It replaces this agent's previous one. */
  async open(entrance: Vec3, dir: Direction): Promise<string> {
    const p = entrance.floored()
    const taken = Object.entries(await this.store.load()).find(
      ([name, m]) => name !== this.name && Math.hypot(m.x - p.x, m.z - p.z) < SPACING,
    )
    if (taken) throw new Error(`too close to ${taken[0]}'s mine; choose a spot ${SPACING} blocks away`)
    const mine = { x: p.x, y: p.y, z: p.z, dir, done: 0 }
    if (this.area && !inArea(this.area, plan(mine)[0]!.feet)) {
      throw new Error(`a mine there would leave the area (${describeArea(this.area)})`)
    }
    await this.store.save(this.name, mine)
    this.mine = mine
    const news = `My mine entrance is at ${where(mine)}, heading ${dir}.`
    this.announce(news)
    this.record(mine, new Map())
    return news
  }

  /** Open a mine where the bot stands, only well away from anything built. */
  private async openHere(): Promise<void> {
    const built = this.bot.findBlocks({
      matching: (b: Block) => b.boundingBox === 'block' && !NATURAL.test(b.name) && !/_(leaves|log)$/.test(b.name),
      maxDistance: 8,
      count: 1,
    })
    if (built.length) {
      throw new Error('there are built blocks nearby; move to open ground, or have an operator say "mine here"')
    }
    const here = this.bot.entity.position
    const dir = (Object.keys(DIRECTIONS) as Direction[])
      .find((d) => inArea(this.area, plan({ ...here.floored(), dir: d, done: 0 } as Mine)[0]!.feet))
    if (!dir) throw new Error('no room for a mine inside the area here')
    await this.open(here, dir)
  }

  /** Dig up to "cells" further and take any ore that shows. */
  async dig(cells: number, walk: Walk, signal: AbortSignal): Promise<string> {
    await this.load()
    if (!this.mine) await this.openHere()
    const mine = this.mine!
    const layout = plan(mine)
    const got = new Map<string, number>()
    const began = Date.now()
    let dug = 0
    let why = ''
    try {
      // Return with a result before the action timeout would discard it.
      while (dug < cells && Date.now() - began < 60_000) {
        if (mine.done >= layout.length) {
          why = 'This mine is worked out; an operator can say "mine here" to start another.'
          break
        }
        const { from, feet, clear } = layout[mine.done]!
        await walk(new goals.GoalBlock(from.x, from.y, from.z), signal)
        this.check(feet, clear)
        for (const p of clear) await this.clear(p, got, signal)
        for (const p of clear) {
          for (const side of SIDES) {
            const next = p.plus(side)
            const block = this.bot.blockAt(next)
            // Ore under the floor is left, to keep the way walkable.
            if (next.y >= feet.y && block?.name.endsWith('_ore') && inArea(this.area, next)) {
              await this.clear(next, got, signal)
            }
          }
        }
        await walk(new goals.GoalBlock(feet.x, feet.y, feet.z), signal)
        mine.done++
        dug++
      }
    } catch (error) {
      signal.throwIfAborted()
      why = (error as Error).message
    } finally {
      await this.store.save(this.name, mine)
      if (dug || got.size) this.record(mine, got)
    }
    const items = [...got].map(([name, n]) => `${name}×${n}`).join(', ') || 'nothing'
    if (!dug && why) throw new Error(why)
    return [`Dug ${dug} further (${items}).`, why, `${this.describe()}.`].filter(Boolean).join(' ')
  }

  /** Refuse the next step before touching it if it is built, wet, a drop or outside the area. */
  private check(feet: Vec3, clear: Vec3[]): void {
    if (!inArea(this.area, feet)) throw new Error('The mine has reached the edge of the area.')
    for (const p of clear) {
      const block = this.bot.blockAt(p)
      if (!block) throw new Error(`cannot see ${where(p)} yet`)
      const fluid = [block, ...SIDES.map((s) => this.bot.blockAt(p.plus(s)))].find((b) => b && FLUID.test(b.name))
      if (fluid) throw new Error(`Stopped: ${fluid.name} next to ${where(p)}.`)
      if (block.boundingBox === 'block' && !NATURAL.test(block.name)) {
        throw new Error(`Stopped: ${block.name} at ${where(p)} is not natural ground.`)
      }
    }
    if (this.bot.blockAt(feet.offset(0, -1, 0))?.boundingBox !== 'block') {
      throw new Error(`Stopped: there is a drop below ${where(feet)}.`)
    }
  }

  private async clear(p: Vec3, got: Map<string, number>, signal: AbortSignal): Promise<void> {
    // More than once, because gravel and sand fall into the gap.
    for (let i = 0; i < 8; i++) {
      signal.throwIfAborted()
      const block = this.bot.blockAt(p)
      if (!block || block.boundingBox !== 'block' || !NATURAL.test(block.name)) return
      const tool = this.bot.pathfinder.bestHarvestTool(block)
      if (tool) await this.bot.equip(tool, 'hand')
      // Ore dug with the wrong tool is destroyed, so leave it for later.
      if (block.name.endsWith('_ore') && !block.canHarvest(this.bot.heldItem?.type ?? null)) return
      if (!this.bot.canDigBlock(block)) throw new Error(`cannot reach ${block.name} at ${where(p)}`)
      const cancel = () => this.bot.stopDigging()
      signal.addEventListener('abort', cancel, { once: true })
      try {
        await this.bot.dig(block)
      } finally {
        signal.removeEventListener('abort', cancel)
      }
      got.set(block.name, (got.get(block.name) ?? 0) + 1)
    }
  }
}
