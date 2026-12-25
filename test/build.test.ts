import assert from 'node:assert/strict'
import { test } from 'node:test'
import prismarineRegistry from 'prismarine-registry'
import { Vec3 } from 'vec3'
import { Builder, compile, memoryDocuments } from '../src/build.ts'

const registry = (prismarineRegistry as any)('1.21.4')
const limits = { maxBlocks: 500, maxSize: 16, blocksPerSecond: 50 }

/** Flat grass at y=63, with whatever the console and the test put above it. */
function world() {
  const blocks = new Map<string, { name: string; states: Record<string, string> }>()
  const commands: string[] = []
  const bot = {
    registry,
    username: 'Mason',
    players: {},
    game: { dimension: 'overworld' },
    entity: { position: new Vec3(-3, 64, -3) },
    lookAt: async () => {},
    blockAt: (p: Vec3) => {
      const set = blocks.get(`${p.x} ${p.y} ${p.z}`)
      return { name: set?.name ?? (p.y < 64 ? 'grass_block' : 'air'), getProperties: () => set?.states ?? {} }
    },
  } as any
  const run = async (batch: string[]) => batch.map((command) => {
    commands.push(command)
    const [, at, name, states] = command.match(/setblock (-?\d+ -?\d+ -?\d+) minecraft:(\w+)(?:\[(.*)\])?$/)!
    blocks.set(at!, { name: name!, states: Object.fromEntries((states?.split(',') ?? []).map((s) => s.split('='))) })
    return 'Changed the block at 0, 0, 0'
  })
  const documents = memoryDocuments()
  const builder = () => new Builder({ bot, run, name: 'Mason', limits, documents })
  return { blocks, commands, documents, builder, run: builder() }
}

const signal = new AbortController().signal
const walk = async () => {}
const hut = [
  { name: 'walls', shapes: [{ shape: 'walls' as const, block: 'oak_planks', from: [0, 0, 0], to: [2, 1, 2] }] },
  {
    name: 'door and light',
    shapes: [
      { shape: 'box' as const, block: 'oak_door', states: { facing: 'north' }, from: [1, 0, 0], to: [1, 0, 0] },
      { shape: 'box' as const, block: 'torch', from: [1, 0, 1], to: [1, 0, 1] },
    ],
  },
]

test('shapes compile in building order, with whole doors and only safe blocks', () => {
  const plan = { origin: [10, 64, 10], stages: hut }
  const cells = compile(plan, registry, limits)
  assert.equal(cells.length, 17) // 16 wall cells, two of them the door, plus the torch
  // What needs support comes after the walls, lowest first.
  assert.deepEqual(cells.slice(-3).map((c) => c.block), ['oak_door', 'torch', 'oak_door'])
  assert.deepEqual(cells.filter((c) => c.block === 'oak_door').map((c) => c.states.half), ['lower', 'upper'])
  const one = (extra: object) => () => compile({ origin: [0, 64, 0], stages: [{ name: 's', shapes: [{ shape: 'box', block: 'stone', from: [0, 0, 0], to: [0, 0, 0], ...extra }] }] } as any, registry, limits)
  assert.throws(one({ block: 'tnt' }), /may not be used/)
  assert.throws(one({ block: 'stone]; op alex' }), /unknown block/)
  assert.throws(one({ states: { facing: 'up] run op' } }), /has no state/)
  assert.throws(one({ to: [40, 0, 0] }), /from the origin/)
  assert.throws(one({ to: [16, 16, 16] }), /over 500 blocks/)
})

test('a requested build is logged, planned, placed and resumed by a new process', async () => {
  const { run, builder, commands, documents, blocks } = world()
  assert.match(await run.logRequest('alex', 'a little hut'), /#1/)
  assert.match(await run.logRequest('alex', 'a little hut'), /Already logged/)
  await run.plan({ name: 'hut', purpose: 'for alex', origin: [0, 64, 0], request: 1, stages: hut })
  assert.match(documents.bodies.get('fleet/builds/Mason-plans.md')!, /## hut: 0\/17 blocks/)

  const restarted = builder()
  await restarted.load()
  assert.match(restarted.describe(), /"hut" 0\/17 blocks \(request #1\).*#1 from alex: a little hut/)
  assert.match(await restarted.build(undefined, walk, signal), /placed 17, finished/)
  assert.equal(commands.length, 17)
  await restarted.logProgress(1, 'Miner1', 'brought\n## more wood')
  const log = documents.bodies.get('fleet/builds/Mason-requests.md')!
  assert.match(log, /## #1 from alex\n\n- .* asked: a little hut\n- plan "hut": finished\n- finished\n- .* Miner1 reported: brought ## more wood\n/)
  assert.doesNotMatch(restarted.describe(), /open build requests/)

  // Going over a finished plan only repairs what is missing.
  blocks.delete('0 64 0')
  assert.match(await restarted.build('hut', walk, signal), /placed 1, finished/)
})

test('what others built is left alone', async () => {
  const { run, blocks, commands } = world()
  blocks.set('0 64 0', { name: 'chest', states: {} })
  await assert.rejects(run.plan({ name: 'hut', purpose: 'p', origin: [0, 64, 0], stages: hut }), /already built there \(chest/)
  blocks.delete('0 64 0')
  await run.plan({ name: 'hut', purpose: 'p', origin: [0, 64, 0], stages: hut })
  blocks.set('2 64 2', { name: 'chest', states: {} })
  assert.match(await run.build('hut', walk, signal), /finished, 1 blocks were in the way/)
  assert.equal(blocks.get('2 64 2')!.name, 'chest')
  assert.equal(commands.length, 16)
})
