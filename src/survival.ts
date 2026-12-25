/** Staying alive, and getting things back after failing to. */
import { setTimeout as sleep } from 'node:timers/promises'
import type { Bot } from 'mineflayer'
import { HOSTILE_MOBS } from './knowledge.ts'

type Entity = Bot['entity']

const SWORDS = ['netherite', 'diamond', 'iron', 'stone', 'copper', 'golden', 'wooden'].map((m) => `${m}_sword`)
const REACH = 3.5

export async function equipSword(bot: Bot): Promise<void> {
  const carried = bot.inventory.items()
  const sword = SWORDS.map((name) => carried.find((i) => i.name === name)).find((i) => i)
  if (sword) await bot.equip(sword, 'hand')
}

/**
 * Hit back at a hostile mob while it is within reach, without waiting for the model. It does not
 * walk, so it leaves whatever path is being followed alone; chasing is up to attack_mob.
 */
export function selfDefense(bot: Bot, everyMs = 650): (attacker: Entity) => Promise<void> {
  let fighting = false
  return async (attacker) => {
    if (fighting || !HOSTILE_MOBS.includes(attacker.name ?? '')) return
    const near = () => bot.entities[attacker.id] && attacker.position.distanceTo(bot.entity.position) <= REACH
    if (!near()) return
    fighting = true
    try {
      await equipSword(bot)
      for (let swings = 0; swings < 30 && bot.health > 0 && near(); swings++) {
        await bot.lookAt(attacker.position.offset(0, (attacker.height ?? 1) * 0.8, 0), true)
        bot.attack(attacker)
        await sleep(everyMs)
      }
    } finally {
      fighting = false
    }
  }
}

/** What to tell the model once it has respawned. "carried" is what the server left it with. */
export function deathReport(
  position: { x: number; y: number; z: number }, dimension: string, carried: { name: string; count: number }[],
): string {
  const where = `x=${Math.floor(position.x)}, y=${Math.floor(position.y)}, z=${Math.floor(position.z)} in ${dimension}`
  if (carried.length) {
    const kept = carried.map((i) => `${i.name}×${i.count}`).join(', ')
    return `You died at ${where} and respawned. The server left you with: ${kept}. There is nothing to go back for unless something is missing.`
  }
  return `You died at ${where} and respawned with nothing. Your items are on the ground there and vanish after a few minutes: go now and use pick_up_items.`
}
