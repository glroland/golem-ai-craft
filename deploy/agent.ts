/**
 * Add or remove an agent in the Helm values files. An agent is one entry under "agents:", built from
 * its mission file; the chart needs nothing else. Run with --help for usage.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { parse, stringify } from 'yaml'
import { parseConfig } from '../src/config.ts'

const USAGE = `usage:
  agent.ts add NAME [--from scout|alfred|...] [--env ocp|k3s]
  agent.ts remove NAME [--env ocp|k3s]

add     Writes NAME into the values files (both unless --env) from missions/<name>.yaml.
        Without that file, it is first cloned from missions/<from>.yaml (default: scout).
remove  Takes NAME out of the values files. The mission file is kept.`

/** What belongs to one agent. The rest, such as server and LLM, comes from the shared "config". */
const PER_AGENT = ['mission', 'behavior', 'area', 'start', 'appearance', 'idle', 'rescue']

type Entry = Record<string, unknown>
type Values = { config: Entry; agents?: Record<string, Entry> | null }

const read = (text: string) => parse(text, { merge: true }) as Values
export const agentKey = (name: string) => name.toLowerCase().replaceAll('_', '-').replace(/^-+|-+$/g, '')

/** The text of an entry, indented to sit under "agents:". */
const block = (key: string, entry: Entry) =>
  stringify({ [key]: entry }, { lineWidth: 0 }).trimEnd().split('\n').map((l) => (l ? `  ${l}` : l)).join('\n')

/** The values file as text before, inside and after "agents:", so that the rest stays as written. */
function split(text: string) {
  const lines = text.split('\n')
  const from = lines.findIndex((l) => /^agents:/.test(l))
  if (from < 0) throw new Error('there is no "agents:" section')
  let to = lines.findIndex((l, i) => i > from && /^[^\s#]/.test(l))
  if (to < 0) to = lines.length
  // Blank lines and comments just above the next section belong to it.
  while (to > from + 1 && /^(#.*)?$/.test(lines[to - 1]!)) to--
  return { before: lines.slice(0, from), body: lines.slice(from + 1, to), after: lines.slice(to) }
}

const assemble = (before: string[], body: string[], after: string[]) =>
  [...before, body.some((l) => /^  [^\s#]/.test(l)) ? 'agents:' : 'agents: {}', ...body, ...after].join('\n')

export function addAgent(values: string, mission: Entry): string {
  const name = String(mission.name)
  const key = agentKey(name)
  const { config, agents } = read(values)
  if (agents?.[key]) throw new Error(`there is already an agent "${key}"`)
  if (Object.values(agents ?? {}).some((a) => a.name === name)) throw new Error(`another agent is already named ${name}`)
  const entry: Entry = { enabled: true, name }
  for (const field of PER_AGENT) {
    if (mission[field] !== undefined && !isDeepStrictEqual(mission[field], config[field])) entry[field] = mission[field]
  }
  const { before, body, after } = split(values)
  return assemble(before, [...body, block(key, entry)], after)
}

export function removeAgent(values: string, key: string): string {
  const agents = read(values).agents ?? {}
  if (!Object.hasOwn(agents, key)) throw new Error(`there is no agent "${key}"`)
  const { before, body, after } = split(values)
  // Cut the body into one chunk per entry; comments between entries are chunks of their own.
  const chunks: { key?: string; lines: string[] }[] = []
  for (const line of body) {
    const start = line.match(/^  ([^\s#][^:]*):/)
    if (start || /^ {0,2}#/.test(line) || !chunks.length) chunks.push({ ...(start && { key: start[1]! }), lines: [line] })
    else chunks.at(-1)!.lines.push(line)
  }
  const anchors = chunks.find((c) => c.key === key)!.lines.join('\n').match(/&[\w-]+/g) ?? []
  const kept = chunks.filter((c) => c.key !== key).flatMap((c) => {
    // An entry that copies from the removed one has to be written out in full.
    const copies = anchors.some((a) => new RegExp(`\\*${a.slice(1)}(?![\\w-])`).test(c.lines.join('\n')))
    return copies ? [block(c.key!, agents[c.key!]!)] : c.lines
  })
  const result = assemble(before, kept, after)
  read(result) // fail here rather than write a file that does not parse
  return result
}

function main(args: string[]): void {
  const { values: options, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { from: { type: 'string', default: 'scout' }, env: { type: 'string' }, help: { type: 'boolean' } },
  })
  const [command, name] = positionals
  if (options.help) return console.log(USAGE)
  if ((command !== 'add' && command !== 'remove') || !name) throw new Error(USAGE)
  if (!/^\w{3,16}$/.test(name)) throw new Error('NAME must be a Minecraft username: 3-16 letters, digits or _')
  if (options.env && !['ocp', 'k3s'].includes(options.env)) throw new Error('--env is ocp or k3s')

  const root = fileURLToPath(new URL('..', import.meta.url))
  const shown = (path: string) => relative(root, path)
  const files = (options.env ? [options.env] : ['ocp', 'k3s'])
    .map((env) => join(root, `deploy/helm/golem-ai-craft/values-${env}.yaml`))
  const key = agentKey(name)
  let change = (text: string) => removeAgent(text, key)

  if (command === 'add') {
    const path = join(root, `missions/${key}.yaml`)
    const template = join(root, `missions/${options.from.toLowerCase()}.yaml`)
    const source = existsSync(path) ? path : template
    const text = readFileSync(source, 'utf8').replace(/^name:\s*\S+/m, `name: ${name}`)
    parseConfig(text) // the agent would refuse to start on a bad mission file
    const mission = parse(text) as Entry
    change = (values) => addAgent(values, mission)
    // Change nothing unless every file can be changed.
    files.forEach((file) => change(readFileSync(file, 'utf8')))
    if (source !== path) {
      writeFileSync(path, text)
      console.log(`created ${shown(path)} from ${shown(template)}; edit its mission, then remove and add to apply it`)
    }
  }
  const results = files.map((file) => [file, change(readFileSync(file, 'utf8'))] as const)
  for (const [file, text] of results) {
    writeFileSync(file, text)
    console.log(`${command === 'add' ? 'added to' : 'removed from'} ${shown(file)}: ${key}`)
  }
  console.log('Check with "make chart ENV=ocp", then commit and push to deploy.')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
}
