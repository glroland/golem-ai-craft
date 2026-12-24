import { describeArea, inArea } from './area.ts'
import type { Config } from './config.ts'

export type Teleport = 'here' | 'take'
export type Command = Teleport | 'mine'

const PHRASES: Record<string, Command> = {
  'mine here': 'mine',
  'tp here': 'here', 'teleport here': 'here', 'tp to me': 'here', 'teleport to me': 'here',
  'take me': 'take', 'tp me': 'take', 'teleport me': 'take',
}

/**
 * "Scout, tp here", "Scout, take me", "Scout, mine here": handled in code, so the model can never
 * move players or choose where an operator's mine goes.
 * Only the exact phrase counts ("take me to the village" goes to the model). In public chat the
 * bot must be named, or every bot would answer at once.
 */
export function playerCommand(config: Config, text: string, whisper: boolean): Command | undefined {
  const words = text.toLowerCase().replace(/[^\w\s]/g, ' ').trim().split(/\s+/)
  const name = config.name.toLowerCase()
  if (!whisper && !words.includes(name)) return
  return PHRASES[words.filter((w) => w !== name).join(' ')]
}

/** Carry out a teleport for a player and return what to tell them. */
export async function teleport(
  kind: Teleport, config: Config, player: string, send: (command: string) => Promise<string>,
): Promise<string> {
  // Unlike chat, an empty operator list allows nobody.
  if (!config.chat.operators.includes(player)) return 'Only listed operators can teleport.'
  if (!/^\w{1,16}$/.test(player)) return 'I cannot teleport that name.'
  if (kind === 'here' && config.area) {
    // The player may be out of sight, so ask the server where they are.
    const reply = await send(`data get entity ${player} Pos`)
    const found = reply.match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/)
    if (!found) return 'I could not find where you are.'
    const [x, y, z] = found.slice(1).map(Number) as [number, number, number]
    if (!inArea(config.area, { x, y, z })) return `You are outside my area (${describeArea(config.area)}).`
  }
  const reply = await send(kind === 'here' ? `tp ${config.name} ${player}` : `tp ${player} ${config.name}`)
  // Failures such as "No entity was found" come back as ordinary replies.
  if (!reply.startsWith('Teleported')) return `That did not work: ${reply || 'no reply from the server'}`
  return kind === 'here' ? 'On my way: teleported to you.' : 'Teleported you to me.'
}
