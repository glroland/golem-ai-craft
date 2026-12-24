import type { Config } from './config.ts'

const MAX = 240

/**
 * Model output becomes in-game chat. A leading "/" would run a server command,
 * so it is stripped from every line.
 */
export function toChatLines(message: string, maxLines = 5): string[] {
  const lines: string[] = []
  for (const raw of message.split(/[\r\n]+/)) {
    let rest = raw.replace(/[\u0000-\u001f\u007f§]/g, ' ').trim()
    while (rest) {
      let cut = rest.length <= MAX ? rest.length : rest.lastIndexOf(' ', MAX)
      if (cut <= 0) cut = MAX
      const line = rest.slice(0, cut).replace(/^[\s/]+/, '')
      if (line) lines.push(line)
      rest = rest.slice(cut).trim()
    }
  }
  return lines.slice(0, maxLines)
}

/** Decides whether a player message reaches the agent. */
export function accepts(config: Config, username: string, text: string, whisper: boolean): boolean {
  if (username === config.name) return false
  const { operators, respondTo } = config.chat
  if (operators.length && !operators.includes(username)) return false
  if (whisper || respondTo === 'all') return true
  return text.toLowerCase().includes(config.name.toLowerCase())
}

/** "stop" / "Scout stop": handled in code so it works while the model is busy. */
export function isStopCommand(config: Config, text: string): boolean {
  const words = text.toLowerCase().replace(/[^\w\s]/g, ' ').trim().split(/\s+/)
  return words.filter((w) => w !== config.name.toLowerCase()).join(' ') === 'stop'
}
