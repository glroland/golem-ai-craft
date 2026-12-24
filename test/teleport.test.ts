import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseConfig } from '../src/config.ts'
import { teleport, playerCommand } from '../src/teleport.ts'

const config = (extra = '') => parseConfig(`
name: Scout
mission: Gather wood.
llm: { baseURL: "http://127.0.0.1:1/v1", model: test }
chat: { operators: [alex] }
${extra}`)

test('only the exact phrase, addressed to this bot, is a teleport', () => {
  const c = config()
  assert.equal(playerCommand(c, 'Scout, tp here!', false), 'here')
  assert.equal(playerCommand(c, 'Scout, teleport to me', false), 'here')
  assert.equal(playerCommand(c, 'take me Scout', false), 'take')
  assert.equal(playerCommand(c, 'tp here', true), 'here')
  assert.equal(playerCommand(c, 'tp here', false), undefined)
  assert.equal(playerCommand(c, 'Scout, mine here', false), 'mine')
  assert.equal(playerCommand(c, 'Scout take me to the village', false), undefined)
})

test('teleports are for listed operators and stay inside the area', async () => {
  const sent: string[] = []
  const at = (x: number) => async (command: string) => {
    sent.push(command)
    return command.startsWith('data') ? `alex has the following entity data: [${x}d, 64.0d, -0.5d]` : 'Teleported A to B'
  }
  const boxed = config('area: { min: { x: -10, z: -10 }, max: { x: 10, z: 10 } }')

  assert.match(await teleport('here', config(), 'eve', at(0)), /Only listed operators/)
  assert.match(await teleport('here', boxed, 'alex', at(50.5)), /outside my area/)
  assert.deepEqual(sent, ['data get entity alex Pos'])

  sent.length = 0
  await teleport('here', boxed, 'alex', at(5.5))
  await teleport('take', boxed, 'alex', at(50.5))
  assert.deepEqual(sent, ['data get entity alex Pos', 'tp Scout alex', 'tp alex Scout'])
  assert.match(await teleport('take', boxed, 'alex', async () => 'No entity was found'), /did not work/)
})
