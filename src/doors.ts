/**
 * Walking through wooden doors and fence gates. mineflayer-pathfinder treats them as walls, open or
 * not, so it is told they are passable, and code opens them on the way and closes them behind.
 */
import type { Bot } from 'mineflayer'
import type { Movements } from 'mineflayer-pathfinder'
import { Vec3 } from 'vec3'

/** Iron doors need a button or lever, so they stay walls. */
const byHand = (name: string | undefined) => !!name && /(_door|_fence_gate)$/.test(name) && name !== 'iron_door'

/** How near the middle of a door the bot is when it opens it, and how far when it closes it. */
const OPEN_WITHIN = 2
const CLOSE_BEYOND = 1.8
const REACH = 4.5
/** The server takes a moment to report the new state; asking again sooner would toggle it back. */
const AGAIN_MS = 800

type Method = (...args: any[]) => any

export function passDoors(bot: Bot, movements: Movements): void {
  const inner = movements as unknown as { getBlock: Method; getMoveDiagonal: Method }
  const getBlock = inner.getBlock.bind(movements)
  inner.getBlock = (pos: Vec3, dx: number, dy: number, dz: number) => {
    const block = getBlock(pos, dx, dy, dz)
    if (byHand(block.name)) Object.assign(block, { safe: true, physical: false, openable: false, height: pos.y + dy })
    return block
  }

  const isDoor = (p: Vec3) => byHand(bot.blockAt(p)?.name)
  // Only straight through: cutting a corner would walk into the frame or the open door.
  const diagonal = inner.getMoveDiagonal.bind(movements)
  inner.getMoveDiagonal = (node: Vec3, dir: { x: number; z: number }, neighbors: unknown[]) => {
    const beside = [[0, 0], [dir.x, 0], [0, dir.z], [dir.x, dir.z]]
    const doored = beside.some(([x, z]) => [0, 1].some((y) => isDoor(new Vec3(node.x + x!, node.y + y, node.z + z!))))
    if (!doored) diagonal(node, dir, neighbors)
  }

  /** Doors the current path goes through. */
  let ahead: Vec3[] = []
  const opened = new Map<string, Vec3>()
  const asked = new Map<string, number>()

  bot.on('path_update' as any, ({ path }: { path: { x: number; y: number; z: number }[] }) => {
    ahead = []
    for (const node of path) {
      // The pathfinder has already moved waypoints on a door up on top of it; bring them back.
      let y = Math.floor(node.y)
      while (isDoor(new Vec3(node.x, y - 1, node.z).floored())) y--
      const cell = new Vec3(node.x, y, node.z).floored()
      if (!isDoor(cell)) continue
      Object.assign(node, { x: cell.x + 0.5, y, z: cell.z + 0.5 })
      ahead.push(cell)
    }
  })

  const distance = (p: Vec3) => Math.hypot(p.x + 0.5 - bot.entity.position.x, p.z + 0.5 - bot.entity.position.z)

  /** Open or close a door, if it is not that way already. */
  const set = (cell: Vec3, open: boolean): boolean => {
    const block = bot.blockAt(cell)
    if (!block || !byHand(block.name) || String(block.getProperties().open) === String(open)) return false
    const ask = `${cell} ${open}`
    if (Date.now() - (asked.get(ask) ?? 0) < AGAIN_MS) return false
    asked.set(ask, Date.now())
    void bot.activateBlock(block).catch((error) => console.warn(`[doors] ${(error as Error).message}`))
    return true
  }

  bot.on('physicsTick', () => {
    if (bot.pathfinder.goal) {
      for (const cell of ahead) {
        const near = distance(cell) < OPEN_WITHIN && Math.abs(cell.y - bot.entity.position.y) < 1.5
        if (near && set(cell, true)) opened.set(cell.toString(), cell)
      }
    }
    for (const [id, cell] of opened) {
      const d = distance(cell)
      // Out of reach: it has to stay as it is.
      if (d > REACH) opened.delete(id)
      else if (d > CLOSE_BEYOND && set(cell, false)) opened.delete(id)
    }
  })
}
