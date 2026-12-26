import assert from 'node:assert/strict'
import { test } from 'node:test'
import minecraftData from 'minecraft-data'
import { Vec3 } from 'vec3'
import { farmTool } from '../src/farm.ts'
import { runTool } from '../src/tools.ts'

const registry = minecraftData('1.21.4')

/** A row of crops, each on the given ground. */
function field(rows: { crop: string; age: number; ground?: string }[], carried: string[]) {
  const names = rows.map((r) => r.crop)
  const dug: number[] = []
  const planted: number[] = []
  let held = ''
  const bot = {
    registry,
    inventory: { items: () => carried.map((name) => ({ name })) },
    blockAt: (p: Vec3) => {
      const row = rows[p.x]!
      if (p.y === 63) return { name: row.ground ?? 'farmland', position: p }
      return { name: names[p.x], position: p, getProperties: () => ({ age: row.age }) }
    },
    dig: async (block: { position: Vec3 }) => void dug.push(block.position.x),
    equip: async (item: { name: string }) => void (held = item.name),
    placeBlock: async (ground: { position: Vec3 }) => {
      planted.push(ground.position.x)
      assert.ok(held)
    },
  }
  const tool = farmTool(bot as any, async () => {}, () => rows.map((_, x) => new Vec3(x, 64, 0)))
  const run = () => runTool([tool], 'farm', '{}', new AbortController().signal, 30_000)
  return { run, dug, planted }
}

test('farm harvests only ripe crops on farmland that it can replant', async () => {
  const { run, dug, planted } = field([
    { crop: 'wheat', age: 7 },
    { crop: 'wheat', age: 3 },
    { crop: 'carrots', age: 7 },
    { crop: 'wheat', age: 7, ground: 'dirt' },
    { crop: 'beetroots', age: 3 },
  ], ['wheat_seeds', 'beetroot_seeds'])

  const result = await run()
  assert.deepEqual(dug, [0, 4])
  assert.deepEqual(planted, [0, 4])
  assert.match(result, /wheat×1, beetroots×1\. 1 more ripe, 1 still growing\..*carrot\./)
})
