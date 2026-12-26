import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Vec3 } from 'vec3'
import { aim, canShoot, clearShot, shoot } from '../src/archery.ts'

const mob = (id: number, name: string, x: number, z = 0) => ({ id, name, width: 0.6, height: 1.95, position: new Vec3(x, 64, z) })

function fakeBot(wall?: number) {
  const done: string[] = []
  const bot = {
    entity: { id: 0, position: new Vec3(0, 64, 0) },
    entities: {} as Record<number, ReturnType<typeof mob>>,
    blockAt: (p: Vec3) => ({ boundingBox: p.y < 64 || (wall !== undefined && Math.floor(p.x) === wall) ? 'block' : 'empty' }),
    inventory: { items: () => [{ name: 'bow' }, { name: 'spectral_arrow' }] },
    heldItem: { name: 'bow' },
    quickBarSlot: 0,
    equip: async () => {},
    look: async () => {},
    activateItem: () => void done.push('draw'),
    deactivateItem: () => void done.push('loose'),
    setQuickBarSlot: () => void done.push('put away'),
  }
  return { bot: bot as any, done, add: (e: ReturnType<typeof mob>) => (bot.entities[e.id] = e) }
}
const east = -Math.PI / 2

test('the aim allows for the arrow falling', () => {
  assert.ok(aim(10, 0)!.pitch > 0)
  assert.ok(aim(30, 0)!.pitch > aim(10, 0)!.pitch)
  assert.equal(aim(500, 0), undefined)
})

test('the bow is held when a wall or a villager is in the way', () => {
  const { bot, add } = fakeBot()
  const zombie = add(mob(1, 'zombie', 15))
  const { pitch } = aim(15, -0.35)!
  assert.equal(clearShot(bot, zombie as any, east, pitch), true)
  add(mob(2, 'skeleton', 8))
  assert.equal(clearShot(bot, zombie as any, east, pitch), true)
  add(mob(3, 'villager', 8, 0.5))
  assert.equal(clearShot(bot, zombie as any, east, pitch), false)
  delete bot.entities[3]
  add(mob(4, 'player', 22)) // behind, where a miss would go
  assert.equal(clearShot(bot, zombie as any, east, pitch), false)
  assert.equal(clearShot(fakeBot(5).bot, zombie as any, east, pitch), false)
})

test('an arrow is loosed at a clear target, and a cancelled draw fires nothing', async () => {
  const { bot, add, done } = fakeBot()
  const zombie = add(mob(1, 'zombie', 15)) as any
  assert.equal(canShoot(bot, zombie), true)
  assert.equal(canShoot(bot, mob(2, 'enderman', 15) as any), false)
  assert.equal(await shoot(bot, zombie, new AbortController().signal, 1), true)
  assert.deepEqual(done.splice(0), ['draw', 'loose'])
  const abort = new AbortController()
  const drawing = shoot(bot, zombie, abort.signal, 10_000)
  setImmediate(() => abort.abort())
  await assert.rejects(drawing)
  assert.deepEqual(done, ['draw', 'put away'])
})
