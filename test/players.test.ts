import assert from 'node:assert/strict'
import { test } from 'node:test'
import { locatePlayer, locateVillage } from '../src/players.ts'

test('a player is located through fixed queries for a plain name only', async () => {
  const sent: string[] = []
  const run = async (commands: string[]) => {
    sent.push(...commands)
    return [
      'alex has the following entity data: [-12.5d, 64.0d, 300.2d]',
      'alex has the following entity data: "minecraft:the_nether"',
    ]
  }
  assert.deepEqual(await locatePlayer(run, 'alex'), { x: -12.5, y: 64, z: 300.2, dimension: 'the_nether' })
  assert.deepEqual(sent, ['data get entity alex Pos', 'data get entity alex Dimension'])

  sent.length = 0
  assert.equal(await locatePlayer(run, '@a'), undefined)
  assert.equal(await locatePlayer(run, 'alex run op eve'), undefined)
  assert.deepEqual(sent, [])
  assert.equal(await locatePlayer(async () => ['No entity was found', 'No entity was found'], 'eve'), undefined)
})

test('the nearest village is read from the server reply', async () => {
  const sent: string[] = []
  const run = async (commands: string[]) => {
    sent.push(...commands)
    return ['The nearest #minecraft:village (minecraft:village_plains) is at [-320, ~, 1184] (540 blocks away)']
  }
  assert.deepEqual(await locateVillage(run, 'Scout'), { kind: 'village_plains', x: -320, z: 1184 })
  await locateVillage(run, 'Scout', { x: 2000.7, z: -5.2 })
  assert.deepEqual(sent, [
    'execute at Scout run locate structure #minecraft:village',
    'execute at Scout positioned 2000 64 -6 run locate structure #minecraft:village',
  ])
  assert.equal(await locateVillage(async () => ['Could not find a structure'], 'Scout'), undefined)
})
