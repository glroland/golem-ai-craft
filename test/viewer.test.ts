import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { parseConfig } from '../src/config.ts'
import { drawingScript, translator } from '../src/viewer.ts'

const require = createRequire(import.meta.url)
const Block = require('prismarine-block')('26.1')
const Drawn = require('prismarine-block')('1.21.4')
const Column = require('prismarine-chunk')('26.1')
const DrawnColumn = require('prismarine-chunk')('1.21.4')

test('every block 1.21.4 knows keeps its name and properties', () => {
  const { state } = translator('26.1')
  const known = require('minecraft-data')('1.21.4').blocksByName
  for (const block of require('minecraft-data')('26.1').blocksArray) {
    if (!known[block.name]) continue
    for (let id = block.minStateId; id <= block.maxStateId; id++) {
      const drawn = Drawn.fromStateId(state(id), 0)
      assert.equal(drawn.name, block.name)
      const properties = Block.fromStateId(id, 0).getProperties()
      // Properties and values added or renamed since fall back to the default.
      const shared = (known[block.name].states ?? []).filter(
        (s: any) => s.name in properties && (s.type !== 'enum' || s.values.includes(String(properties[s.name]))))
      for (const { name } of shared) assert.equal(drawn.getProperties()[name], properties[name], `${block.name} ${name}`)
    }
  }
})

test('a column is lifted 64 blocks and translated, whatever its palette', () => {
  const { column } = translator('26.1')
  const stairs = Block.fromProperties('oak_stairs', { facing: 'west', half: 'top' }, 0).stateId
  const original = new Column({ minY: -64, worldHeight: 384 })
  original.setBlockStateId({ x: 1, y: -64, z: 2 }, stairs)
  // Enough different states in one section to fall back to the global palette.
  for (let i = 0; i < 600; i++) original.setBlockStateId({ x: i % 16, y: 32 + (i >> 8), z: (i >> 4) % 16 }, i + 1)
  const sent = DrawnColumn.fromJson(column(original).toJson())
  const drawn = Drawn.fromStateId(sent.getBlockStateId({ x: 1, y: 0, z: 2 }), 0)
  assert.equal(drawn.name, 'oak_stairs')
  assert.equal(drawn.getProperties().facing, 'west')
  assert.equal(Drawn.fromStateId(sent.getBlockStateId({ x: 0, y: 96, z: 0 }), 0).name, Block.fromStateId(1, 0).name)
  assert.equal(original.getBlockStateId({ x: 1, y: -64, z: 2 }), stairs, "the bot's own world is untouched")
})

test('the drawing script no longer takes stairs for air', async () => {
  const script = await drawingScript()
  assert.ok(script.includes('.name.endsWith("air"))return[]'), 'the upstream script changed; check the patch')
})

test('VIEWER_PORT turns the viewer on', () => {
  const mission = 'name: Scout\nmission: Look.\nllm: { baseURL: "http://localhost/v1", model: m }\n'
  assert.equal(parseConfig(mission).viewer, undefined)
  assert.deepEqual(parseConfig(mission, { VIEWER_PORT: '8080' }).viewer, { port: 8080, firstPerson: false, viewDistance: 6 })
})
