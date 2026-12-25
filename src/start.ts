import type { Config } from './config.ts'

type Start = NonNullable<Config['start']>

/**
 * Console commands that put a joining agent at its start and top its equipment up to the listed
 * amounts, so restarts don't pile up items. "name" and the item ids are validated by the config
 * schema, which is what makes them safe to put in a command.
 */
export function startCommands(name: string, start: Start, carried: { name: string; count: number }[]): string[] {
  const commands: string[] = []
  if (start.position) {
    const { x, y, z } = start.position
    commands.push(`tp ${name} ${x} ${y} ${z}`)
  }
  if (start.near) {
    const { x, z } = start.near
    commands.push(`execute in minecraft:overworld run spreadplayers ${x} ${z} 0 16 false ${name}`)
  }
  for (const [item, wanted] of Object.entries(start.equipment)) {
    const have = carried.reduce((n, i) => (i.name === item ? n + i.count : n), 0)
    if (have < wanted) commands.push(`give ${name} minecraft:${item} ${wanted - have}`)
  }
  return commands
}

/** LibsDisguises console command. Both values are validated by the config schema. */
export const disguiseCommand = (name: string, disguise: string) => `disguiseplayer ${name} ${disguise}`
