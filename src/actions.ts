import { setTimeout as sleep } from 'node:timers/promises'
import type { Bot } from 'mineflayer'
import pathfinderPkg from 'mineflayer-pathfinder'
import { Vec3 } from 'vec3'
import { z } from 'zod'
import { canShoot, shoot } from './archery.ts'
import { describeArea, inArea, stepPenalty, type Area } from './area.ts'
import type { Builder } from './build.ts'
import { toChatLines } from './chat.ts'
import type { Config } from './config.ts'
import { passDoors } from './doors.ts'
import { farmTool } from './farm.ts'
import type { Knowledge } from './knowledge.ts'
import type { MineShaft } from './mine.ts'
import { locatePlayer, locateVillage, type Console, type Location } from './players.ts'
import { describeRecipes } from './recipes.ts'
import { equipSword } from './survival.ts'
import { defineTool, type Tool } from './tools.ts'

const { goals, Movements } = pathfinderPkg

const coord = z.object({ x: z.number(), y: z.number(), z: z.number() })
const at = (p: Vec3) => `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`
const count = z.number().int().min(1).max(64).default(1)

const DIRECTIONS = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] } as const
const CONTAINERS = ['chest', 'trapped_chest', 'barrel']
/** Mobs nearer than this are left to the sword. */
const BOW_BEYOND = 6
/** Items smelted by one piece of each fuel, in order of preference. Nothing here is a tool. */
const FUELS: [RegExp, number][] = [[/^(coal|charcoal)$/, 8], [/_planks$/, 1.5], [/_(log|wood)$/, 1.5], [/^stick$/, 0.5]]
const fuelValue = (name: string) => FUELS.find(([pattern]) => pattern.test(name))?.[1]

/** A log with natural leaves above it, as opposed to one somebody built with. */
export function isTree(bot: Bot, log: Vec3): boolean {
  for (let dy = 0; dy <= 8; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        const block = bot.blockAt(log.offset(dx, dy, dz))
        if (block?.name.endsWith('_leaves') && block.getProperties().persistent === false) return true
      }
    }
  }
  return false
}

/** Tools bound to one bot connection. Call after spawn. */
export function minecraftTools(
  bot: Bot, movement: Config['movement'], area?: Area, mine?: MineShaft, run?: Console,
  /** Told how each walk ended, to notice when the bot is trapped. */
  onWalk?: (arrived: boolean, target: string) => void,
  knowledge?: Knowledge,
  builder?: Builder,
): Tool[] {
  const movements = new Movements(bot)
  // Parkour jumps are planned that the bot cannot make, leaving it stuck in place.
  movements.allowParkour = false
  // Off by default so that walking never tears up or litters what players built.
  movements.canDig = movement.allowDigging
  if (!movement.allowPlacing) {
    movements.scafoldingBlocks = []
    movements.allow1by1towers = false
  }
  if (area) {
    const outside = (b: { position: Vec3 }) => (inArea(area, b.position) ? 0 : 1000)
    movements.exclusionAreasStep.push((b) => stepPenalty(area, bot.entity.position, b.position))
    movements.exclusionAreasBreak.push(outside)
    movements.exclusionAreasPlace.push(outside)
  }
  passDoors(bot, movements)
  bot.pathfinder.setMovements(movements)
  bot.pathfinder.thinkTimeout = 10_000

  const itemId = (name: string) => {
    const item = bot.registry.itemsByName[name]
    if (!item) throw new Error(`unknown item "${name}" (use ids like oak_log)`)
    return item.id
  }
  /** Exact id (an ore includes its deepslate form), or a family such as "log" matching every *_log. */
  const blockIds = (name: string) => {
    const exact = bot.registry.blocksByName[name]
    if (exact) {
      const deep = name.endsWith('_ore') ? bot.registry.blocksByName[`deepslate_${name}`] : undefined
      return deep ? [exact.id, deep.id] : [exact.id]
    }
    const family = bot.registry.blocksArray.filter((b) => b.name.endsWith(`_${name}`)).map((b) => b.id)
    if (!family.length) throw new Error(`unknown block "${name}" (use ids like oak_log)`)
    return family
  }
  const requireInside = (p: { x: number; y: number; z: number }, what: string) => {
    if (area && !inArea(area, p)) throw new Error(`${what} is outside your area (${describeArea(area)})`)
  }
  /** Like bot.findBlocks, but only blocks inside the area. */
  const findBlocks = (ids: number[], maxDistance: number, count: number) => {
    const found = bot.findBlocks({ matching: ids, maxDistance, count: area ? 256 : count })
    return found.filter((p) => inArea(area, p)).slice(0, count)
  }
  const findBlock = (ids: number[]) => {
    if (!area) return bot.findBlock({ matching: ids, maxDistance: 32 })
    const p = findBlocks(ids, 32, 1)[0]
    return p ? bot.blockAt(p) : null
  }
  const inInventory = (name: string) => {
    const item = bot.inventory.items().find((i) => i.name === name)
    if (!item) throw new Error(`no ${name} in inventory`)
    return item
  }
  const player = (username: string) => {
    const entity = bot.players[username]?.entity
    if (!entity) throw new Error(`cannot see ${username} (offline or too far away)`)
    return entity
  }

  /** Where a player is: seen by the bot, or else asked of the server. */
  const locate = async (username: string): Promise<Location | undefined> => {
    const seen = bot.players[username]?.entity?.position
    if (seen) return { x: seen.x, y: seen.y, z: seen.z, dimension: bot.game.dimension }
    return run && locatePlayer(run, username)
  }

  async function walk(goal: InstanceType<typeof goals.Goal>, signal: AbortSignal) {
    if (bot.isSleeping) await bot.wake()
    const cancel = () => bot.pathfinder.setGoal(null)
    signal.addEventListener('abort', cancel, { once: true })
    let last = bot.entity.position.clone()
    let stuck = false
    const watchdog = setInterval(() => {
      if (!bot.targetDigBlock && bot.entity.position.distanceTo(last) < 1) {
        stuck = true
        cancel()
      }
      last = bot.entity.position.clone()
    }, 8000)
    // Goals keep their target in different places.
    const { x, z, pos } = goal as { x?: number; z?: number; pos?: Vec3 }
    const target = `${Math.floor(x ?? pos?.x ?? 0)},${Math.floor(z ?? pos?.z ?? 0)}`
    try {
      await bot.pathfinder.goto(goal)
    } catch (error) {
      signal.throwIfAborted()
      onWalk?.(false, target)
      if (stuck) throw new Error(`got stuck at ${at(bot.entity.position)}; try another route or target`)
      throw error
    } finally {
      clearInterval(watchdog)
      signal.removeEventListener('abort', cancel)
    }
    signal.throwIfAborted()
    // goto() also resolves when there is no path at all, so check where we ended up.
    const here = bot.entity.position.floored()
    const arrived = [here, here.offset(0, 1, 0)].some((p) => goal.isEnd(p as unknown as Parameters<typeof goal.isEnd>[0]))
    onWalk?.(arrived, target)
    if (!arrived) throw new Error(`no walkable path from ${at(here)}`)
  }

  /** Walk onto the item that fell from a mined block. */
  async function pickUpDrop(mined: Vec3, signal: AbortSignal) {
    await sleep(500, undefined, { signal })
    const drop = bot.nearestEntity((e) => e.name === 'item' && e.position.distanceTo(mined) < 5)
    if (!drop) return
    // An unreachable drop is not fatal; the caller reports it.
    await walk(new goals.GoalBlock(drop.position.x, drop.position.y, drop.position.z), signal)
      .catch(() => signal.throwIfAborted())
    await sleep(600, undefined, { signal })
  }

  /** Walk to the block at "position", or to the nearest one of the given kinds. */
  async function approach(kinds: string[], position: z.infer<typeof coord> | undefined, signal: AbortSignal) {
    const ids = kinds.map((k) => bot.registry.blocksByName[k]!.id)
    const block = position
      ? bot.blockAt(new Vec3(position.x, position.y, position.z).floored())
      : findBlock(ids)
    if (!block || !kinds.includes(block.name)) {
      throw new Error(position ? `no ${kinds[0]} at that position` : `no ${kinds[0]} within 32 blocks`)
    }
    const p = block.position
    requireInside(p, `that ${block.name}`)
    await walk(new goals.GoalNear(p.x, p.y, p.z, 2), signal)
    return block
  }

  /** Open a block's window, use it, and always close it again. */
  async function withWindow<W extends { close(): void }, R>(opening: Promise<W>, use: (window: W) => Promise<R>) {
    // mineflayer waits forever for a window that never opens, such as a chest with a block on top.
    const timer = new AbortController()
    const window = await Promise.race([
      opening,
      sleep(5000, undefined, { signal: timer.signal }).then(() => {
        opening.then((w) => w.close(), () => {})
        throw new Error('it did not open (is something on top of it?)')
      }),
    ]).finally(() => timer.abort())
    try {
      return await use(window)
    } finally {
      window.close()
    }
  }

  /** Note what a container holds now, for the other agents. */
  const seen = (block: { name: string; position: Vec3 }, chest: { containerItems(): { name: string; count: number }[] }) =>
    void knowledge?.chest(block.name, block.position, bot.game.dimension, chest.containerItems())

  const listItems = (items: { name: string; count: number }[]) =>
    items.map((i) => `${i.name}×${i.count}`).join(', ') || 'empty'

  return [
    defineTool({
      name: 'say',
      description: 'Send a chat message. Set "to" to whisper one player.',
      input: z.object({ message: z.string(), to: z.string().regex(/^\w{1,16}$/).optional() }),
      run: ({ message, to }) => {
        for (const line of toChatLines(message)) to ? bot.whisper(to, line) : bot.chat(line)
        return 'Sent.'
      },
    }),
    defineTool({
      name: 'look_around',
      description: 'List nearby players, mobs, dropped items and common block types.',
      input: z.object({ radius: z.number().int().min(4).max(48).default(16) }),
      run: ({ radius }) => {
        const me = bot.entity.position
        const entities = Object.values(bot.entities)
          .filter((e) => e !== bot.entity && e.position.distanceTo(me) <= radius)
          .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))
          .slice(0, 20)
          .map((e) => `${e.username ?? e.name} ${at(e.position)}`)
        const blocks = new Map<string, number>()
        for (const p of bot.findBlocks({ matching: (b) => b.name !== 'air', maxDistance: Math.min(radius, 16), count: 2000 })) {
          const name = bot.blockAt(p)?.name ?? 'unknown'
          blocks.set(name, (blocks.get(name) ?? 0) + 1)
        }
        const top = [...blocks].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([n, c]) => `${n}×${c}`)
        return `Entities: ${entities.join(', ') || 'none'}\nClosest blocks: ${top.join(', ')}`
      },
    }),
    defineTool({
      name: 'locate_players',
      description: 'Find where players are, however far away. Lists everyone online unless "username" is given.',
      input: z.object({ username: z.string().optional() }),
      run: async ({ username }) => {
        const names = username ? [username] : Object.keys(bot.players).filter((n) => n !== bot.username)
        const lines: string[] = []
        for (const name of names) {
          const p = await locate(name)
          if (!p) {
            lines.push(`${name}: unknown (offline${run ? '' : ', or too far away to see'})`)
            continue
          }
          const spot = new Vec3(p.x, p.y, p.z)
          const distance = p.dimension === bot.game.dimension
            ? `, ${Math.round(spot.distanceTo(bot.entity.position))} blocks away` : ''
          lines.push(`${name}: ${at(spot)} in ${p.dimension}${distance}`)
        }
        return lines.join('\n') || 'No other players are online.'
      },
    }),
    ...(run
      ? [defineTool({
          name: 'find_village',
          description:
            'Find the village nearest to you, or to the point "from", at any distance. Ask from far-off points to find others.',
          input: z.object({ from: z.object({ x: z.number(), z: z.number() }).optional() }),
          run: async ({ from }) => {
            const village = await locateVillage(run, bot.username, from)
            if (!village) return 'The server found no village there.'
            const { kind, x, z } = village
            void knowledge?.village(kind, x, z, bot.game.dimension)
            const me = bot.entity.position
            const distance = Math.round(Math.hypot(x - me.x, z - me.z))
            return `${kind} at x=${x}, z=${z} in ${bot.game.dimension}, ${distance} blocks from you.`
          },
        })]
      : []),
    defineTool({
      name: 'find_blocks',
      description: 'Find positions of the nearest blocks of one type.',
      input: z.object({ block: z.string(), count, maxDistance: z.number().int().min(4).max(128).default(48) }),
      run: ({ block, count, maxDistance }) => {
        const found = findBlocks(blockIds(block), maxDistance, count)
        return found.length ? found.map((p) => `${bot.blockAt(p)?.name} ${at(p)}`).join(', ') : `No ${block} within ${maxDistance} blocks.`
      },
    }),
    defineTool({
      name: 'inventory',
      description: 'List carried items.',
      input: z.object({}),
      run: () => bot.inventory.items().map((i) => `${i.name}×${i.count}`).join(', ') || 'empty',
    }),
    defineTool({
      name: 'go_to',
      description: 'Walk to coordinates. Leave out y if you do not know the height.',
      input: coord.partial({ y: true }).extend({ range: z.number().min(0).max(16).default(1) }),
      run: async ({ x, y, z, range }, signal) => {
        requireInside({ x, y: y ?? bot.entity.position.y, z }, 'that spot')
        await walk(y === undefined ? new goals.GoalNearXZ(x, z, range) : new goals.GoalNear(x, y, z, range), signal)
        return `Arrived at ${at(bot.entity.position)}.`
      },
    }),
    defineTool({
      name: 'go_to_player',
      description: 'Walk to a player.',
      input: z.object({ username: z.string() }),
      run: async ({ username }, signal) => {
        const p = await locate(username)
        if (!p) throw new Error(`cannot find ${username} (offline${run ? '' : ' or too far away'})`)
        if (p.dimension !== bot.game.dimension) throw new Error(`${username} is in ${p.dimension}`)
        requireInside(p, username)
        signal.throwIfAborted()
        await walk(new goals.GoalNear(p.x, p.y, p.z, 2), signal)
        return `Reached ${username}.`
      },
    }),
    defineTool({
      name: 'explore',
      description: 'Walk in a compass direction to see new terrain, stopping early if "lookFor" comes into range.',
      input: z.object({
        direction: z.enum(['north', 'south', 'east', 'west']),
        distance: z.number().int().min(16).max(128).default(64),
        lookFor: z.string().optional(),
      }),
      run: async ({ direction, distance, lookFor }, signal) => {
        const ids = lookFor ? blockIds(lookFor) : undefined
        const [dx, dz] = DIRECTIONS[direction]
        const start = bot.entity.position.clone()
        const sighting = () => {
          const found = ids ? findBlocks(ids, 48, 5) : []
          return found.length ? ` Found ${found.map((p) => `${bot.blockAt(p)?.name} ${at(p)}`).join(', ')}.` : ''
        }
        const report = () => `Now at ${at(bot.entity.position)}.`
        const began = Date.now()
        for (let gone = 0; gone < distance; ) {
          const found = sighting()
          if (found) return `${report()}${found}`
          // Return with a result before the action timeout would discard it.
          if (Date.now() - began > 60_000) return `${report()} Stopped partway; explore again to continue.`
          gone = Math.min(gone + 16, distance)
          let x = start.x + dx * gone
          let z = start.z + dz * gone
          let edge = false
          if (area) {
            const clampedX = Math.min(Math.max(x, area.min.x), area.max.x)
            const clampedZ = Math.min(Math.max(z, area.min.z), area.max.z)
            edge = clampedX !== x || clampedZ !== z
            x = clampedX
            z = clampedZ
          }
          try {
            // Stop exactly at the edge; elsewhere near enough will do.
            await walk(new goals.GoalNearXZ(x, z, edge ? 1 : 3), signal)
          } catch (error) {
            signal.throwIfAborted()
            if (bot.entity.position.distanceTo(start) < 4) throw error
            return `${report()} Could not go further ${direction}.${sighting()}`
          }
          if (edge) return `${report()} Reached the edge of your area.${sighting()}`
        }
        return `${report()}${sighting() || (lookFor ? ` No ${lookFor} seen.` : '')}`
      },
    }),
    defineTool({
      name: 'follow_player',
      description: 'Keep following a player in the background until stop_moving or another movement.',
      input: z.object({ username: z.string() }),
      run: ({ username }) => {
        requireInside(player(username).position, username)
        bot.pathfinder.setGoal(new goals.GoalFollow(player(username), 3), true)
        return `Following ${username}.`
      },
    }),
    defineTool({
      name: 'stop_moving',
      description: 'Stop walking or following.',
      input: z.object({}),
      run: () => {
        bot.pathfinder.setGoal(null)
        return 'Stopped.'
      },
    }),
    defineTool({
      name: 'collect_blocks',
      description: 'Cut logs from trees and pick them up. For stone, ore and anything in the ground, use mine.',
      input: z.object({ block: z.string(), count }),
      run: async ({ block, count }, signal) => {
        const ids = blockIds(block)
        if (!ids.every((id) => bot.registry.blocks[id]!.name.endsWith('_log'))) {
          throw new Error('collect_blocks is only for logs from trees; use mine for anything else')
        }
        const unreachable = new Set<string>()
        let mined = 0
        let failures = 0
        let pickups = 0
        const onCollect = (collector: { username?: string }) => {
          if (collector.username === bot.username) pickups++
        }
        bot.on('playerCollect', onCollect)
        try {
          while (mined < count && failures < 5) {
            const p = findBlocks(ids, 48, 64)
              .find((c) => !unreachable.has(c.toString()) && isTree(bot, c))
            if (!p) break
            try {
              await walk(new goals.GoalLookAtBlock(p, bot.world), signal)
            } catch {
              signal.throwIfAborted()
              unreachable.add(p.toString())
              failures++
              continue
            }
            const target = bot.blockAt(p)!
            const tool = bot.pathfinder.bestHarvestTool(target)
            if (tool) await bot.equip(tool, 'hand')
            if (!bot.canDigBlock(target)) throw new Error(`cannot dig ${block} at ${at(p)}`)
            const cancel = () => bot.stopDigging()
            signal.addEventListener('abort', cancel, { once: true })
            try {
              await bot.dig(target)
            } finally {
              signal.removeEventListener('abort', cancel)
            }
            signal.throwIfAborted()
            mined++
            await pickUpDrop(p, signal)
          }
        } catch (error) {
          throw new Error(`mined ${mined}/${count} ${block}, then: ${(error as Error).message}`)
        } finally {
          bot.off('playerCollect', onCollect)
        }
        const missed = pickups < mined ? ' Some drops were not picked up; check inventory.' : ''
        const skipped = failures ? ` (${failures} were out of reach)` : ''
        return `Mined ${mined}/${count} ${block}${skipped}.${missed}`
      },
    }),
    farmTool(bot, walk, findBlocks),
    ...(mine
      ? [defineTool({
          name: 'mine',
          description:
            'Dig further in your own mine (a staircase, then tunnels) and take the stone and ore. The first use opens it, away from buildings.',
          input: z.object({ steps: z.number().int().min(1).max(32).default(8) }),
          run: ({ steps }, signal) => mine.dig(steps, walk, signal),
        })]
      : []),
    ...(builder ? builder.tools(walk) : []),
    defineTool({
      name: 'recipe',
      description: 'Look up how to craft or smelt an item, and what smelting it makes.',
      input: z.object({ item: z.string() }),
      run: ({ item }) =>
        // true: include recipes that need a table, whether or not one is near.
        describeRecipes(item, bot.recipesAll(itemId(item), null, true), (id) => bot.registry.items[id]!.name),
    }),
    defineTool({
      name: 'craft',
      description: 'Craft an item. Uses a crafting table within 32 blocks when the recipe needs one.',
      input: z.object({ item: z.string(), times: count }),
      run: async ({ item, times }, signal) => {
        const id = itemId(item)
        const table = findBlock(blockIds('crafting_table'))
        let recipe = bot.recipesFor(id, null, times, null)[0]
        let useTable: typeof table | undefined
        if (!recipe && table) {
          recipe = bot.recipesFor(id, null, times, table)[0]
          if (recipe) {
            useTable = table
            const p = table.position
            await walk(new goals.GoalNear(p.x, p.y, p.z, 2), signal)
          }
        }
        if (!recipe) {
          throw new Error(`cannot craft ${item}: missing ingredients${table ? '' : ' or a nearby crafting_table'}`)
        }
        await bot.craft(recipe, times, useTable ?? undefined)
        return `Crafted ${item} (${times}×).`
      },
    }),
    defineTool({
      name: 'smelt',
      description:
        'Smelt or cook items in a furnace within 32 blocks. Waits up to a minute; collect the rest later with take_smelted.',
      input: z.object({ item: z.string(), count, fuel: z.string().optional().describe('default: coal, charcoal or wood') }),
      run: async ({ item, count, fuel }, signal) => {
        const input = inInventory(item)
        const block = await approach(['furnace'], undefined, signal)
        return withWindow(bot.openFurnace(block), async (furnace) => {
          const where = `furnace at ${at(block.position)}`
          const loaded = furnace.inputItem()
          if (loaded && loaded.name !== item) throw new Error(`${where} is busy smelting ${loaded.name}`)
          const carried = (name: string) =>
            furnace.items().reduce((n, i) => (i.name === name ? n + i.count : n), 0)
          const amount = Math.min(count, carried(item))
          // Fuel must not eat into the items being smelted.
          const spare = (name: string) => carried(name) - (name === item ? amount : 0)
          const inFurnace = furnace.fuelItem()
          const names = fuel ? [fuel] : inFurnace ? [inFurnace.name] : furnace.items().map((i) => i.name)
          const rank = (name: string) => FUELS.findIndex(([pattern]) => pattern.test(name))
          const chosen = names.filter((n) => fuelValue(n) && spare(n) > 0).sort((a, b) => rank(a) - rank(b))[0]
          if (inFurnace && fuel && inFurnace.name !== fuel) throw new Error(`${where} already holds ${inFurnace.name} as fuel`)
          if (!chosen && !inFurnace) throw new Error(`no fuel${fuel ? ` (${fuel})` : ''}: carry coal, charcoal or wood`)

          if (furnace.outputItem()) await furnace.takeOutput()
          if (chosen) {
            const wanted = Math.ceil(amount / fuelValue(chosen)!) - (inFurnace?.count ?? 0)
            const n = Math.min(wanted, spare(chosen))
            if (n > 0) await furnace.putFuel(itemId(chosen), null, n)
          }
          await furnace.putInput(input.type, null, amount)

          const deadline = Date.now() + Math.min(amount * 10 + 5, 60) * 1000
          let done = 0
          let changed = Date.now()
          // One item takes 10 seconds, so 15 without output means nothing is cooking.
          while (furnace.inputItem() && Date.now() < deadline && Date.now() - changed < 15_000) {
            await sleep(500, undefined, { signal })
            const now = furnace.outputItem()?.count ?? 0
            if (now !== done) {
              done = now
              changed = Date.now()
            }
          }
          const output = furnace.outputItem()
          const left = furnace.inputItem()?.count ?? 0
          if (!output) {
            if (furnace.inputItem()) await furnace.takeInput()
            throw new Error(`nothing came out: ${item} may not be smeltable, or there was not enough fuel`)
          }
          const got = `${output.name}×${output.count}`
          await furnace.takeOutput()
          return `Took ${got} from the ${where}.${left ? ` ${left} ${item} still inside; use take_smelted later.` : ''}`
        })
      },
    }),
    defineTool({
      name: 'take_smelted',
      description: 'Collect finished items from a furnace.',
      input: z.object({ position: coord.optional().describe('default: nearest furnace') }),
      run: async ({ position }, signal) => {
        const block = await approach(['furnace'], position, signal)
        return withWindow(bot.openFurnace(block), async (furnace) => {
          const output = furnace.outputItem()
          const got = output ? `Took ${output.name}×${output.count}.` : 'Nothing is ready.'
          if (output) await furnace.takeOutput()
          const left = furnace.inputItem()
          return left ? `${got} Still inside: ${left.name}×${left.count}.` : got
        })
      },
    }),
    defineTool({
      name: 'look_in_chest',
      description: 'List what is in a chest or barrel.',
      input: z.object({ position: coord.optional().describe('default: nearest one') }),
      run: async ({ position }, signal) => {
        const block = await approach(CONTAINERS, position, signal)
        return withWindow(bot.openContainer(block), async (chest) => {
          seen(block, chest)
          return `${block.name} at ${at(block.position)}: ${listItems(chest.containerItems())}`
        })
      },
    }),
    defineTool({
      name: 'deposit_in_chest',
      description: 'Put carried items into a chest or barrel.',
      input: z.object({ item: z.string(), count, position: coord.optional().describe('default: nearest one') }),
      run: async ({ item, count, position }, signal) => {
        const stack = inInventory(item)
        const block = await approach(CONTAINERS, position, signal)
        return withWindow(bot.openContainer(block), async (chest) => {
          const n = Math.min(count, chest.items().reduce((sum, i) => (i.type === stack.type ? sum + i.count : sum), 0))
          await chest.deposit(stack.type, null, n)
          seen(block, chest)
          return `Put ${item}×${n} in the ${block.name} at ${at(block.position)}.`
        })
      },
    }),
    defineTool({
      name: 'withdraw_from_chest',
      description: 'Take items out of a chest or barrel.',
      input: z.object({ item: z.string(), count, position: coord.optional().describe('default: nearest one') }),
      run: async ({ item, count, position }, signal) => {
        const id = itemId(item)
        const block = await approach(CONTAINERS, position, signal)
        return withWindow(bot.openContainer(block), async (chest) => {
          const there = chest.containerItems().reduce((sum, i) => (i.type === id ? sum + i.count : sum), 0)
          if (!there) throw new Error(`no ${item} in the ${block.name} at ${at(block.position)}`)
          const n = Math.min(count, there)
          await chest.withdraw(id, null, n)
          seen(block, chest)
          return `Took ${item}×${n} from the ${block.name} at ${at(block.position)}.`
        })
      },
    }),
    defineTool({
      name: 'place_block',
      description: 'Place a carried block at coordinates. The spot must be empty and touch a solid block.',
      input: coord.extend({ block: z.string() }),
      run: async ({ block, x, y, z }, signal) => {
        const target = new Vec3(x, y, z).floored()
        requireInside(target, at(target))
        const current = bot.blockAt(target)
        if (!current || current.boundingBox !== 'empty') throw new Error(`${at(target)} is not empty`)
        const faces = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]
          .map(([a, b, c]) => new Vec3(a!, b!, c!))
        const face = faces.find((f) => bot.blockAt(target.plus(f))?.boundingBox === 'block')
        if (!face) throw new Error('no solid neighbor to place against')
        await walk(new goals.GoalPlaceBlock(target, bot.world, { range: 4 } as ConstructorParameters<typeof goals.GoalPlaceBlock>[2]), signal)
        await bot.equip(inInventory(block), 'hand')
        await bot.placeBlock(bot.blockAt(target.plus(face))!, face.scaled(-1))
        return `Placed ${block} at ${at(target)}.`
      },
    }),
    defineTool({
      name: 'equip',
      description: 'Hold or wear a carried item.',
      input: z.object({ item: z.string(), slot: z.enum(['hand', 'head', 'torso', 'legs', 'feet', 'off-hand']).default('hand') }),
      run: async ({ item, slot }) => {
        await bot.equip(inInventory(item), slot)
        return `Equipped ${item}.`
      },
    }),
    defineTool({
      name: 'eat',
      description: 'Eat a carried food item.',
      input: z.object({ item: z.string() }),
      run: async ({ item }) => {
        await bot.equip(inInventory(item), 'hand')
        await bot.consume()
        return `Ate ${item}. Food is now ${bot.food}/20.`
      },
    }),
    defineTool({
      name: 'give_item',
      description: 'Walk to a player and toss them items.',
      input: z.object({ username: z.string(), item: z.string(), count }),
      run: async ({ username, item, count }, signal) => {
        const stack = inInventory(item)
        const p = player(username).position
        requireInside(p, username)
        await walk(new goals.GoalNear(p.x, p.y, p.z, 2), signal)
        // Aim at their feet: a level throw sails over their head.
        await bot.lookAt(player(username).position, true)
        const n = Math.min(count, bot.inventory.count(stack.type, null))
        let received = false
        const onCollect = (collector: { username?: string }) => {
          if (collector.username === username) received = true
        }
        bot.on('playerCollect', onCollect)
        try {
          await bot.toss(stack.type, null, n)
          for (let i = 0; i < 16 && !received; i++) await sleep(250, undefined, { signal })
        } finally {
          bot.off('playerCollect', onCollect)
        }
        return received
          ? `Gave ${n} ${item} to ${username}.`
          : `Tossed ${n} ${item} toward ${username}, but did not see them pick it up.`
      },
    }),
    defineTool({
      name: 'sleep',
      description:
        'Sleep in a bed within 32 blocks, at night or in a thunderstorm. Also sets where you respawn. Call again to stay in bed.',
      input: z.object({}),
      run: async (_, signal) => {
        if (!bot.isSleeping) {
          const beds = findBlocks(blockIds('bed'), 32, 16)
          if (!beds.length) throw new Error('no bed within 32 blocks; villages have them')
          let why = 'every bed is taken'
          for (const p of beds) {
            const bed = bot.blockAt(p)!
            if (bed.getProperties().occupied === true) continue
            try {
              await walk(new goals.GoalNear(p.x, p.y, p.z, 2), signal)
              await bot.sleep(bed)
              break
            } catch (error) {
              signal.throwIfAborted()
              why = (error as Error).message
            }
          }
          if (!bot.isSleeping) throw new Error(`could not sleep: ${why}`)
        }
        // The night only passes if enough players sleep, so report back before the action times out.
        try {
          for (let i = 0; i < 120 && bot.isSleeping; i++) await sleep(500, undefined, { signal })
        } catch (error) {
          if (bot.isSleeping) await bot.wake().catch(() => {})
          throw error
        }
        return bot.isSleeping ? 'Still in bed. Call sleep again to stay until morning.' : 'Woke up.'
      },
    }),
    defineTool({
      name: 'pick_up_items',
      description: 'Pick up items lying on the ground, here or around "position" (such as where you died).',
      input: z.object({ position: coord.optional(), radius: z.number().int().min(1).max(16).default(8) }),
      run: async ({ position, radius }, signal) => {
        const centre = position ? new Vec3(position.x, position.y, position.z) : bot.entity.position.clone()
        requireInside(centre, at(centre))
        if (position) await walk(new goals.GoalNear(centre.x, centre.y, centre.z, 2), signal)
        const carried = () => {
          const totals = new Map<string, number>()
          for (const i of bot.inventory.items()) totals.set(i.name, (totals.get(i.name) ?? 0) + i.count)
          return totals
        }
        const before = carried()
        const tried = new Set<number>()
        const lying = () => bot.nearestEntity((e) =>
          e.name === 'item' && !tried.has(e.id) && e.position.distanceTo(centre) <= radius && inArea(area, e.position))
        for (let drop = lying(); drop && tried.size < 40; drop = lying()) {
          tried.add(drop.id)
          await walk(new goals.GoalBlock(drop.position.x, drop.position.y, drop.position.z), signal)
            .catch(() => signal.throwIfAborted())
          await sleep(600, undefined, { signal })
        }
        const got = [...carried()]
          .map(([name, n]) => ({ name, count: n - (before.get(name) ?? 0) }))
          .filter((i) => i.count > 0)
        const left = [...tried].filter((id) => bot.entities[id]).length
        return `Picked up ${got.length ? listItems(got) : 'nothing'}.${left ? ` ${left} could not be reached or carried.` : ''}`
      },
    }),
    defineTool({
      name: 'attack_mob',
      description: 'Fight the nearest mob of a type (not players) until it is gone, with your best sword, or with a bow from a distance if you carry one and arrows.',
      input: z.object({ mob: z.string() }),
      run: async ({ mob }, signal) => {
        const target = bot.nearestEntity((e) => e.type !== 'player' && e.name === mob)
        if (!target || target.position.distanceTo(bot.entity.position) > 24) throw new Error(`no ${mob} nearby`)
        requireInside(target.position, `the ${mob}`)
        let following = false
        const follow = (on: boolean) => {
          if (on !== following) bot.pathfinder.setGoal(on ? new goals.GoalFollow(target, 2) : null, on)
          following = on
        }
        try {
          while (bot.entities[target.id]) {
            signal.throwIfAborted()
            if (!inArea(area, target.position)) return `The ${mob} left your area.`
            if (bot.health <= 6) return `Retreating: health is ${bot.health}.`
            const distance = target.position.distanceTo(bot.entity.position)
            if (distance > BOW_BEYOND && canShoot(bot, target)) {
              follow(false)
              // With no safe shot from here, move for a better one.
              if (await shoot(bot, target, signal)) await sleep(300, undefined, { signal })
              else {
                follow(true)
                await sleep(1000, undefined, { signal })
              }
              continue
            }
            follow(true)
            if (distance <= 3) {
              await equipSword(bot)
              await bot.lookAt(target.position.offset(0, (target.height ?? 1) * 0.8, 0), true)
              bot.attack(target)
            }
            await sleep(650, undefined, { signal })
          }
          return `The ${mob} is gone.`
        } finally {
          bot.pathfinder.setGoal(null)
        }
      },
    }),
  ]
}
