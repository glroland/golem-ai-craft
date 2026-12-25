import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseConfig } from '../src/config.ts'
import { rescue, StuckDetector } from '../src/rescue.ts'

const config = (extra = '') => parseConfig(`
name: Scout
mission: Gather wood.
llm: { baseURL: "http://127.0.0.1:1/v1", model: test }
chat: { operators: [alex] }
${extra}`)
const at = (x: number) => ({ x, y: 64, z: 0 })

test('stuck means several targets failing from one spot, and is not repeated at once', () => {
  let time = 0
  const stuck = new StuckDetector(3, () => time)
  const fail = (x: number, target: string) => stuck.failed(at(x), target)

  assert.deepEqual([fail(0, 'a'), fail(0, 'a'), fail(0, 'a')], [false, false, false])
  stuck.arrived()
  assert.deepEqual([fail(0, 'a'), fail(0, 'b'), fail(20, 'c')], [false, false, false])
  assert.deepEqual([fail(21, 'd'), fail(20, 'e')], [false, true])
  assert.deepEqual([fail(0, 'a'), fail(0, 'b'), fail(0, 'c')], [false, false, false])
  time = 5 * 60_000
  assert.equal(fail(0, 'd'), true)
})

test('rescue goes home, or else to a village, or else to an online operator', async () => {
  const sent: string[] = []
  const run = async (commands: string[]) => {
    sent.push(...commands)
    return commands.map((c) => c.endsWith('Pos') ? 'x has: [5.0d, 64.0d, 0.0d]'
      : c.endsWith('Dimension') ? 'x has: "minecraft:overworld"' : 'Teleported Scout to there')
  }
  assert.equal(await rescue(config('rescue: { home: { x: 1, y: 70, z: 2 } }'), run, []), 'home (1, 70, 2)')
  assert.deepEqual(sent, ['execute in minecraft:overworld run tp Scout 1 70 2'])

  sent.length = 0
  assert.equal(await rescue(config(), run, ['eve', 'alex']), 'alex')
  assert.equal(sent.at(-1), 'tp Scout alex')

  await assert.rejects(rescue(config(), run, ['eve']), /no village or online operator/)

  const nearVillage = async (commands: string[]) => {
    sent.push(...commands)
    return commands.map((c) => c.includes('locate') ? 'The nearest #minecraft:village (minecraft:village_plains) is at [120, ~, -40] (9 blocks away)'
      : c.includes('spreadplayers') ? 'Spread 1 entity/entities around 120, -40' : 'No entity was found')
  }
  sent.length = 0
  assert.equal(await rescue(config(), nearVillage, ['alex']), 'the village at x=120, z=-40')
  assert.equal(sent.at(-1), 'execute in minecraft:overworld run spreadplayers 120 -40 0 16 false Scout')
  const small = config('area: { min: { x: -1, z: -1 }, max: { x: 1, z: 1 } }')
  await assert.rejects(rescue(small, nearVillage, []), /inside my area/)
  const boxed = config('area: { min: { x: -1, z: -1 }, max: { x: 1, z: 1 } }')
  await assert.rejects(rescue(boxed, run, ['alex']), /inside my area/)
  await assert.rejects(rescue(config(), async () => ['No entity was found'], ['alex']), /online operator/)
  assert.throws(() => config('area: { min: { x: 0, z: 0 }, max: { x: 1, z: 1 } }\nrescue: { home: { x: 9, y: 1, z: 0 } }'))
})
