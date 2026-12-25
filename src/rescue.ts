/**
 * Getting a trapped agent out. Code, not the model, decides that it is stuck and moves it, so this
 * works even when the model has given up, and breaks no blocks.
 */
import { describeArea, inArea } from './area.ts'
import type { Config } from './config.ts'
import { locatePlayer, locateVillage, type Console } from './players.ts'

/** Failures within this distance of each other count as the same place. */
const SAME_PLACE = 4
/** A rescue that did not help is not repeated at once. */
const COOLDOWN_MS = 5 * 60_000

type Point = { x: number; y: number; z: number }

/** Stuck means that walks to several different places have failed, all from about one spot. */
export class StuckDetector {
  private from?: Point
  private targets = new Set<string>()
  private rescued = -Infinity
  private afterFailures: number
  private now: () => number

  constructor(afterFailures: number, now = Date.now) {
    this.afterFailures = afterFailures
    this.now = now
  }

  arrived(): void {
    this.from = undefined
    this.targets.clear()
  }

  /** Record a failed walk; true when it is time for a rescue. */
  failed(position: Point, target: string): boolean {
    const { from } = this
    if (!from || Math.hypot(position.x - from.x, position.y - from.y, position.z - from.z) > SAME_PLACE) {
      this.arrived()
      this.from = { x: position.x, y: position.y, z: position.z }
    }
    // Retrying one unreachable target says nothing about being trapped.
    this.targets.add(target)
    if (this.targets.size < this.afterFailures || this.now() - this.rescued < COOLDOWN_MS) return false
    this.rescued = this.now()
    this.arrived()
    return true
  }
}

/**
 * Teleport the agent to its home, or else to the nearest village, or else to an operator who is
 * online. Returns where it went, or throws saying why it could not.
 */
export async function rescue(config: Config, run: Console, online: string[]): Promise<string> {
  const home = config.rescue.home ?? config.start?.position
  const send = async (command: string) => {
    const [reply = ''] = await run([command])
    // Failures come back as ordinary replies.
    if (!reply.startsWith('Teleported')) throw new Error(`the teleport did not work: ${reply || 'no reply'}`)
  }
  if (home) {
    await send(`execute in minecraft:overworld run tp ${config.name} ${home.x} ${home.y} ${home.z}`)
    return `home (${home.x}, ${home.y}, ${home.z})`
  }
  const village = await locateVillage(run, config.name)
  // Villages come without a height, so the server is left to find the surface.
  if (village && inArea(config.area, { ...village, y: config.area?.min.y ?? config.area?.max.y ?? 0 })) {
    const { x, z } = village
    const [reply = ''] = await run([`execute in minecraft:overworld run spreadplayers ${x} ${z} 0 16 false ${config.name}`])
    // It can fail, such as over water; then an operator will have to do.
    if (reply.startsWith('Spread ')) return `the village at x=${x}, z=${z}`
  }
  for (const player of config.chat.operators.filter((name) => online.includes(name))) {
    const at = await locatePlayer(run, player)
    if (!at || !inArea(config.area, at)) continue
    await send(`tp ${config.name} ${player}`)
    return player
  }
  const where = config.area ? ` inside my area (${describeArea(config.area)})` : ''
  throw new Error(`no rescue.home is set, and there is no village or online operator to go to${where}`)
}
