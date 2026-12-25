import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { parseConfig } from '../src/config.ts'
import { packet, rcon } from '../src/rcon.ts'
import { disguiseCommand, startCommands } from '../src/start.ts'

const yaml = (extra: string) => `
name: Scout
mission: Gather wood.
llm: { baseURL: "http://127.0.0.1:1/v1", model: test }
${extra}`

test('start tops up equipment and rejects unsafe or misplaced settings', () => {
  const { start } = parseConfig(yaml('start: { position: { x: 1, y: 64, z: 2 }, equipment: { bread: 16, stone_axe: 1 } }'))
  const carried = [{ name: 'bread', count: 10 }, { name: 'stone_axe', count: 1 }]
  assert.deepEqual(startCommands('Scout', start!, carried), ['tp Scout 1 64 2', 'give Scout minecraft:bread 6'])

  const near = parseConfig(yaml('start: { near: { x: -5, z: 9 } }')).start!
  assert.deepEqual(startCommands('Scout', near, []), ['execute in minecraft:overworld run spreadplayers -5 9 0 16 false Scout'])
  assert.throws(() => parseConfig(yaml('start: { near: { x: 1, z: 2 }, position: { x: 1, y: 64, z: 2 } }')), /not both/)

  assert.throws(() => parseConfig(yaml('start: { equipment: { "bread 1\\nop eve": 1 } }')))
  assert.throws(() => parseConfig(yaml(
    'area: { min: { x: 0, z: 0 }, max: { x: 9, z: 9 } }\nstart: { position: { x: 10, y: 64, z: 0 } }',
  )), /outside area/)
})

test('appearance names a disguise and rejects anything that could extend the command', () => {
  const { appearance } = parseConfig(yaml('appearance: { disguise: wolf }'))
  assert.equal(disguiseCommand('Scout', appearance!.disguise), 'disguiseplayer Scout wolf')
  assert.throws(() => parseConfig(yaml('appearance: { disguise: "wolf\\nop eve" }')))
})

/** A console that accepts one password and echoes commands, replying a byte at a time. */
async function fakeConsole(password: string) {
  const server = createServer((socket) => {
    socket.on('data', (data: Buffer) => {
      const id = data.readInt32LE(4)
      const body = data.toString('utf8', 12, data.length - 2)
      const reply = data.readInt32LE(8) === 3
        ? packet(body === password ? id : -1, 2, '')
        : packet(id, 0, `ran ${body}`)
      for (const byte of reply) socket.write(Buffer.from([byte]))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { port: (server.address() as { port: number }).port, close: () => server.close() }
}

test('rcon logs in and returns a reply per command', async () => {
  const console_ = await fakeConsole('secret')
  try {
    assert.deepEqual(await rcon('127.0.0.1', console_.port, 'secret', ['a', 'b']), ['ran a', 'ran b'])
    await assert.rejects(rcon('127.0.0.1', console_.port, 'wrong', ['a']), /wrong password/)
  } finally {
    console_.close()
  }
})
