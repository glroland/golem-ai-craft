/**
 * Harvesting farms. Only fully grown crops on farmland are broken, and only while carrying the seed,
 * so every harvested spot is planted again and a village farm is left as it was found.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import type { Bot } from 'mineflayer'
import pathfinderPkg from 'mineflayer-pathfinder'
import { Vec3 } from 'vec3'
import { z } from 'zod'
import { defineTool, type Tool } from './tools.ts'

const { goals } = pathfinderPkg

/** By crop block: what plants it, and its age when ripe. */
const CROPS: Record<string, { seed: string; ripe: number }> = {
  wheat: { seed: 'wheat_seeds', ripe: 7 },
  carrots: { seed: 'carrot', ripe: 7 },
  potatoes: { seed: 'potato', ripe: 7 },
  beetroots: { seed: 'beetroot_seeds', ripe: 3 },
}

type Walk = (goal: InstanceType<typeof pathfinderPkg.goals.Goal>, signal: AbortSignal) => Promise<void>

export function farmTool(
  bot: Bot, walk: Walk,
  /** Blocks of these kinds that the agent may act on, nearest first. */
  find: (ids: number[], maxDistance: number, count: number) => Vec3[],
): Tool {
  const seedFor = (name: string) => bot.inventory.items().find((i) => i.name === CROPS[name]!.seed)

  return defineTool({
    name: 'farm',
    description:
      'Harvest ripe wheat, carrots, potatoes and beetroots from farms within 48 blocks, replanting each. Needs a seed, carrot or potato of the same crop in your inventory.',
    input: z.object({ count: z.number().int().min(1).max(32).default(16) }),
    run: async ({ count }, signal) => {
      const ids = Object.keys(CROPS).map((name) => bot.registry.blocksByName[name]!.id)
      const got: Record<string, number> = {}
      const noSeed = new Set<string>()
      let growing = 0
      const ripe: Vec3[] = []
      for (const p of find(ids, 48, 256)) {
        const crop = bot.blockAt(p)
        if (!crop || !CROPS[crop.name] || bot.blockAt(p.offset(0, -1, 0))?.name !== 'farmland') continue
        if (Number(crop.getProperties().age) === CROPS[crop.name]!.ripe) ripe.push(p)
        else growing++
      }

      let harvested = 0
      let unreachable = 0
      for (const p of ripe) {
        if (harvested >= count || unreachable >= 5) break
        signal.throwIfAborted()
        const { name } = bot.blockAt(p)!
        if (!seedFor(name)) {
          noSeed.add(CROPS[name]!.seed)
          continue
        }
        try {
          await walk(new goals.GoalNear(p.x, p.y, p.z, 2), signal)
        } catch {
          signal.throwIfAborted()
          unreachable++
          continue
        }
        // It may have been harvested or trampled on the way over.
        const target = bot.blockAt(p)
        if (target?.name !== name || Number(target.getProperties().age) !== CROPS[name]!.ripe) continue
        await bot.dig(target)
        // No abort check until the spot is planted again.
        const seed = seedFor(name)!
        await bot.equip(seed, 'hand')
        await bot.placeBlock(bot.blockAt(p.offset(0, -1, 0))!, new Vec3(0, 1, 0))
        harvested++
        got[name] = (got[name] ?? 0) + 1
        signal.throwIfAborted()
        // Walk over the spot to pick up what dropped.
        await walk(new goals.GoalBlock(p.x, p.y, p.z), signal).catch(() => signal.throwIfAborted())
        await sleep(500, undefined, { signal })
      }

      const done = Object.entries(got).map(([name, n]) => `${name}×${n}`).join(', ')
      return [
        done ? `Harvested and replanted ${done}.` : 'Harvested nothing.',
        `${ripe.length - harvested} more ripe, ${growing} still growing.`,
        ...(noSeed.size ? [`Skipped crops you have nothing to replant with: ${[...noSeed].join(', ')}.`] : []),
        ...(unreachable ? [`${unreachable} were out of reach.`] : []),
      ].join(' ')
    },
  })
}
