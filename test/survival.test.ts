import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Vec3 } from 'vec3'
import { deathReport, selfDefense } from '../src/survival.ts'

test('self-defense hits hostile mobs in reach with the best sword, and nothing else', async () => {
  const equipped: string[] = []
  let hits = 0
  const mob = (name: string, x: number) => ({ id: 1, name, height: 2, position: new Vec3(x, 64, 0) })
  const bot = {
    health: 20,
    entity: { position: new Vec3(0, 64, 0) },
    entities: {} as Record<number, object>,
    inventory: { items: () => [{ name: 'wooden_sword' }, { name: 'iron_sword' }] },
    equip: async (item: { name: string }) => void equipped.push(item.name),
    lookAt: async () => {},
    attack: () => {
      if (++hits === 3) delete bot.entities[1]
    },
  }
  const defend = selfDefense(bot as any, 1)
  const hurtBy = async (entity: ReturnType<typeof mob>) => {
    bot.entities[1] = entity
    await defend(entity as any)
  }

  await hurtBy(mob('player', 1))
  await hurtBy(mob('skeleton', 12))
  assert.equal(hits, 0)
  await hurtBy(mob('zombie', 2))
  assert.equal(hits, 3)
  assert.deepEqual(equipped, ['iron_sword'])
})

test('the death report sends the agent back only when it lost its items', () => {
  const at = new Vec3(1.5, 12, -3.5)
  assert.match(deathReport(at, 'overworld', []), /x=1, y=12, z=-4 .*pick_up_items/)
  assert.match(deathReport(at, 'overworld', [{ name: 'coal', count: 3 }]), /left you with: coal×3/)
})
