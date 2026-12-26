import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { createPantry, pantryConfig } from '../src/console/pantry.ts'
import { createConsole } from '../src/console/server.ts'

/** A server console that keeps the scoreboard setting and records the other commands. */
function fakeServer() {
  let saved: string | undefined
  const filled: string[] = []
  const run = async (commands: string[]) => commands.map((command) => {
    if (command.startsWith('scoreboard players set')) saved = command.split(' ').at(-1)
    if (command.startsWith('scoreboard players get')) {
      return saved === undefined ? "Can't get value of golem_settings for #pantry; none is set" : `#pantry has ${saved} [golem_settings]`
    }
    if (command.startsWith('execute')) filled.push(command)
    return ''
  })
  return { run, filled }
}

const config = (extra: object = {}) => pantryConfig.parse({ host: 'mc', chest: [1, 64, -2], ...extra })

test('the chest is filled by default, and the settings screen turns that off and on', async (t) => {
  const { run, filled } = fakeServer()
  const pantry = createPantry(config(), run)
  const server = createConsole([], undefined, pantry)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/settings/pantry`
  const post = (body: string, type = 'application/json') => fetch(url, { method: 'POST', body, headers: { 'content-type': type } })

  await pantry.round()
  assert.equal(filled.length, 9)
  assert.match(filled[0]!, /block 1 64 -2 container\.0 with minecraft:cooked_beef 64$/)

  assert.equal((await post('{"enabled":false}', 'text/plain')).status, 400)
  assert.deepEqual(await (await post('{"enabled":false}')).json(), { enabled: false, chest: [1, 64, -2], problem: null })
  await pantry.round()
  assert.equal(filled.length, 9)
  // The saved choice wins over the default after a restart.
  assert.equal((await createPantry(config({ enabled: true }), run).status()).enabled, false)

  assert.equal((await post('{"enabled":true}')).status, 200)
  assert.equal(filled.length, 18, 'switching on fills at once')
})

test('each row repeats its items, and tools come one to a slot', async () => {
  const { run, filled } = fakeServer()
  await createPantry(config({ rows: [['bread'], ['diamond_axe', 'torch']] }), run).round()
  assert.equal(filled.length, 18)
  assert.match(filled[9]!, /minecraft:diamond_axe\[damage=0\] run .* container\.9 with minecraft:diamond_axe 1$/)
  assert.match(filled[10]!, /minecraft:torch\[count=64\] run .* with minecraft:torch 64$/)
  await createPantry(config({ rows: [['bow[enchantments={power:5}]']] }), run).round()
  assert.match(filled.at(-1)!, /minecraft:bow\[damage=0,enchantments=\{power:5\}\] run .* with minecraft:bow\[enchantments=\{power:5\}\] 1$/)
  assert.throws(() => config({ rows: [['diamond_pick']] }), /not an item/)
})

test('nothing is filled without a chest or when off by default, and failures are reported', async () => {
  const { run, filled } = fakeServer()
  for (const extra of [{ chest: null }, { enabled: false }]) await createPantry(config(extra), run).round()
  assert.equal(filled.length, 0)
  const pantry = createPantry(config(), async (commands) => commands.map((c) => (c.startsWith('execute') ? 'That position is not loaded' : '')))
  await pantry.round()
  assert.equal((await pantry.status()).problem, 'That position is not loaded')
})
