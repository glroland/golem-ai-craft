/** Runs server console commands and returns a reply for each. */
export type Console = (commands: string[]) => Promise<string[]>

export interface Location {
  x: number
  y: number
  z: number
  /** As mineflayer names it: "overworld", "the_nether", "the_end". */
  dimension: string
}

/**
 * Where a player is, however far away, or undefined if the server does not know them. Only these
 * fixed queries are sent, and only for a plain name, so callers cannot run other commands.
 */
export async function locatePlayer(run: Console, player: string): Promise<Location | undefined> {
  if (!/^\w{1,16}$/.test(player)) return
  const [pos = '', dim = ''] = await run([`data get entity ${player} Pos`, `data get entity ${player} Dimension`])
  const found = pos.match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/)
  const dimension = dim.match(/"(?:minecraft:)?([^"]+)"/)?.[1]
  if (!found || !dimension) return
  const [x, y, z] = found.slice(1).map(Number) as [number, number, number]
  return { x, y, z, dimension }
}

/**
 * The village nearest a point (default: the agent) in the agent's dimension, or undefined if the
 * server finds none. The reply has no height.
 */
export async function locateVillage(
  run: Console, agent: string, from?: { x: number; z: number },
): Promise<{ x: number; z: number; kind: string } | undefined> {
  const at = from ? ` positioned ${Math.floor(from.x)} 64 ${Math.floor(from.z)}` : ''
  const [reply = ''] = await run([`execute at ${agent}${at} run locate structure #minecraft:village`])
  const found = reply.match(/\((?:minecraft:)?(\w+)\) is at \[(-?\d+), \S+, (-?\d+)\]/)
  if (!found) return
  return { kind: found[1]!, x: Number(found[2]), z: Number(found[3]) }
}
