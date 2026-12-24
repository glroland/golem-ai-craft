import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Vec3 } from 'vec3'
import { consoleStore, memoryStore, MineShaft, plan, type Mine } from '../src/mine.ts'

const mine: Mine = { x: 0, y: 64, z: 0, dir: 'north', done: 0 }

test('every layout is connected, compact and repeatable, and they differ', () => {
  const layouts = new Set<string>()
  for (let x = 0; x < 200; x++) {
    const entrance = { ...mine, x }
    const open = new Set([`${x},64,0`])
    for (const { from, feet } of plan(entrance)) {
      assert.ok(open.has(`${from.x},${from.y},${from.z}`), 'starts somewhere not yet dug')
      assert.ok(!open.has(`${feet.x},${feet.y},${feet.z}`), 'repeats a cell')
      assert.equal(Math.abs(feet.x - from.x) + Math.abs(feet.z - from.z), 1)
      assert.ok(Math.abs(feet.x - x) <= 8, 'strays too far to the side')
      open.add(`${feet.x},${feet.y},${feet.z}`)
    }
    assert.deepEqual(plan(entrance), plan(entrance))
    // The first steps are always stairs.
    assert.deepEqual(plan(entrance)[2]!.feet, new Vec3(x, 61, -3))
    layouts.add(JSON.stringify(plan(entrance).map((c) => c.feet.minus(new Vec3(x, 64, 0)))))
  }
  assert.ok(layouts.size > 190)
})

/** Flat ground below y 64, with whatever "special" blocks are placed. */
function world(special: Record<string, string> = {}) {
  const dug = new Set<string>()
  const name = (p: Vec3) => special[`${p.x},${p.y},${p.z}`] ?? (p.y < 64 && !dug.has(p.toString()) ? 'stone' : 'air')
  const blockAt = (p: Vec3) => ({
    name: name(p), position: p, boundingBox: name(p) === 'air' || name(p) === 'lava' ? 'empty' : 'block', canHarvest: () => true,
  })
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    heldItem: null,
    blockAt,
    findBlocks: () => [],
    canDigBlock: () => true,
    dig: async (b: { position: Vec3 }) => void dug.add(b.position.toString()),
    pathfinder: { bestHarvestTool: () => null },
  }
  return { bot: bot as any, dug }
}

const walk = async () => {}
const signal = new AbortController().signal

test('digging opens and announces a mine, then resumes it', async () => {
  const news: string[] = []
  const store = memoryStore()
  const { bot, dug } = world()
  const shaft = () => new MineShaft({ bot, name: 'Scout', store, announce: (t) => news.push(t) })
  assert.match(await shaft().dig(2, walk, signal), /Dug 2 further \(stone×3\)/)
  assert.match(await shaft().dig(1, walk, signal), / 3\/\d+ dug/)
  assert.deepEqual(news, ['My mine entrance is at 0 64 0, heading north.'])
  assert.equal(dug.size, 6)

  const other = new MineShaft({ bot, name: 'Miner', store, announce: () => {} })
  await assert.rejects(other.open(new Vec3(5, 64, 0), 'north'), /too close to Scout's mine/)
})

test('the mine stops at anything built, and at lava', async () => {
  for (const [block, pattern] of [['oak_planks', /not natural ground/], ['lava', /lava next to/]] as const) {
    const { bot, dug } = world({ '0,62,-2': block })
    const shaft = new MineShaft({ bot, name: 'Scout', store: memoryStore(), announce: () => {} })
    assert.match(await shaft.dig(8, walk, signal), pattern)
    assert.ok(!dug.has(new Vec3(0, 62, -2).toString()))
  }
})

test('mines are saved to and read back from server storage', async () => {
  const sent: string[] = []
  const store = consoleStore(async (commands) => {
    sent.push(...commands)
    return ['Storage golem:mines has the following contents: {Scout: {x: -3, y: 70, z: 12, dir: "west", done: 9}}']
  })
  assert.deepEqual(await store.load(), { Scout: { x: -3, y: 70, z: 12, dir: 'west', done: 9 } })
  await store.save('Scout', mine)
  assert.equal(sent[1], 'data modify storage golem:mines Scout set value {x:0,y:64,z:0,dir:"north",done:0}')
})
