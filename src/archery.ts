/** Shooting mobs with a bow: where to aim, and whether it is safe to let go. */
import { setTimeout as sleep } from 'node:timers/promises'
import type { Bot } from 'mineflayer'
import { Vec3 } from 'vec3'
import { HOSTILE_MOBS } from './knowledge.ts'

type Entity = Bot['entity']

// A fully drawn arrow, per tick: it moves, slows by drag, then falls.
const SPEED = 3
const DRAG = 0.99
const GRAVITY = 0.05
const EYE = 1.52 // where an arrow leaves the player
const DRAW_MS = 1100 // full draw is 20 ticks
/** Endermen dodge arrows and breezes deflect them. */
const ARROW_PROOF = ['enderman', 'breeze']
const HARMLESS = ['item', 'experience_orb', 'arrow', 'spectral_arrow']

/** Where the arrow is after each tick, relative to the start: distance along the ground and height. */
function* flight(pitch: number) {
  let x = 0, y = 0, vx = SPEED * Math.cos(pitch), vy = SPEED * Math.sin(pitch)
  for (let tick = 1; tick <= 100; tick++) {
    x += vx
    y += vy
    vx *= DRAG
    vy = vy * DRAG - GRAVITY
    yield { x, y, tick }
  }
}

/** The height of the arrow and the ticks taken when it has covered this far. */
function reach(pitch: number, distance: number) {
  let last = { x: 0, y: 0, tick: 0 }
  for (const p of flight(pitch)) {
    if (p.x >= distance) {
      const part = (distance - last.x) / (p.x - last.x)
      return { y: last.y + (p.y - last.y) * part, ticks: last.tick + part }
    }
    last = p
  }
  return undefined
}

/** The flattest pitch that lands "distance" away and "height" up, or undefined if it is out of range. */
export function aim(distance: number, height: number): { pitch: number; ticks: number } | undefined {
  // Up to 45 degrees, aiming higher lands higher.
  let low = -Math.PI * 0.49, high = Math.PI / 4
  for (let i = 0; i < 30; i++) {
    const middle = (low + high) / 2
    if ((reach(middle, distance)?.y ?? -Infinity) < height) low = middle
    else high = middle
  }
  const hit = reach(high, distance)
  return hit && Math.abs(hit.y - height) < 0.5 ? { pitch: high, ticks: hit.ticks } : undefined
}

/**
 * Whether the arrow reaches the target without a block in the way, and would hit nothing else worth
 * keeping, on the way or if it misses and flies on.
 */
export function clearShot(bot: Bot, target: Entity, yaw: number, pitch: number): boolean {
  const from = bot.entity.position.offset(0, EYE, 0)
  const distance = Math.hypot(target.position.x - from.x, target.position.z - from.z)
  const bystanders = Object.values(bot.entities).filter((e) =>
    e !== bot.entity && e.id !== target.id && !HOSTILE_MOBS.includes(e.name ?? '') && !HARMLESS.includes(e.name ?? ''))
  let last = from
  for (const p of flight(pitch)) {
    const next = from.offset(-Math.sin(yaw) * p.x, p.y, -Math.cos(yaw) * p.x)
    const steps = Math.ceil(last.distanceTo(next) * 4)
    for (let i = 1; i <= steps; i++) {
      const at = last.plus(next.minus(last).scaled(i / steps))
      // A block beyond the target just stops a miss.
      if (bot.blockAt(at)?.boundingBox === 'block') return Math.hypot(at.x - from.x, at.z - from.z) >= distance - 0.5
      if (bystanders.some((e) => Math.hypot(at.x - e.position.x, at.z - e.position.z) < (e.width ?? 0.6) / 2 + 1
        && at.y > e.position.y - 1 && at.y < e.position.y + (e.height ?? 1.8) + 1)) return false
    }
    last = next
    if (p.x > distance + 16) break
  }
  return true
}

const carried = (bot: Bot, names: RegExp) => bot.inventory.items().find((i) => names.test(i.name))

/** Carrying a bow and arrows, and the mob is one that arrows work on. */
export const canShoot = (bot: Bot, target: Entity) =>
  !ARROW_PROOF.includes(target.name ?? '') && !!carried(bot, /^bow$/) && !!carried(bot, /(^|_)arrow$/)

/**
 * Draw, lead the target and loose one arrow. False, with nothing fired, if there is no safe shot.
 * The bot should be standing still.
 */
export async function shoot(bot: Bot, target: Entity, signal: AbortSignal, drawMs = DRAW_MS): Promise<boolean> {
  /** The look that hits a mob at "position", if there is a safe one. */
  const solve = (position: Vec3) => {
    const delta = position.offset(0, (target.height ?? 1.8) * 0.6, 0).minus(bot.entity.position.offset(0, EYE, 0))
    const solution = aim(Math.hypot(delta.x, delta.z), delta.y)
    const yaw = Math.atan2(-delta.x, -delta.z)
    return solution && clearShot(bot, target, yaw, solution.pitch) ? { yaw, ...solution } : undefined
  }
  const first = solve(target.position)
  if (!first) return false
  await bot.equip(carried(bot, /^bow$/)!, 'hand')
  await bot.look(first.yaw, first.pitch, true)
  const start = target.position.clone()
  const since = Date.now()
  let loosed = false
  bot.activateItem()
  try {
    await sleep(drawMs, undefined, { signal })
    // Aim again where the mob will be when the arrow arrives, going by how it moved during the draw.
    const moved = target.position.minus(start).scaled(50 / Math.max(50, Date.now() - since))
    let shot = solve(target.position)
    if (shot) shot = solve(target.position.offset(moved.x * shot.ticks, 0, moved.z * shot.ticks))
    if (!shot || !bot.entities[target.id] || bot.heldItem?.name !== 'bow') return false
    await bot.look(shot.yaw, shot.pitch, true)
    bot.deactivateItem()
    loosed = true
    return true
  } finally {
    // Releasing the bow would fire it; changing what is held puts it away instead.
    if (!loosed) bot.setQuickBarSlot((bot.quickBarSlot + 1) % 9)
  }
}
