import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import minecraftData from 'minecraft-data'
import { Vec3 } from 'vec3'
import { minecraftTools } from '../src/actions.ts'
import { runTool } from '../src/tools.ts'

const registry = minecraftData('1.21.4')
const stack = (name: string, count: number) => ({ name, count, type: registry.itemsByName[name]!.id })
type Stack = ReturnType<typeof stack>

/** Just enough of a bot: one block of the given kind, and walking that always arrives. */
function fakeBot(kind: string, carried: Stack[], window: object) {
  const block = { name: kind, position: new Vec3(2, 64, 0) }
  const position = new Vec3(0, 64, 0)
  const bot = Object.assign(new EventEmitter(), {
    registry,
    entity: { position },
    inventory: { items: () => carried },
    pathfinder: {
      setMovements() {},
      setGoal() {},
      async goto(goal: { x: number; z: number }) {
        position.x = goal.x
        position.z = goal.z
      },
    },
    findBlock: () => block,
    findBlocks: (): Vec3[] => [],
    blockAt: () => block,
    openContainer: async () => window,
    openFurnace: async () => window,
  })
  const tools = minecraftTools(bot as any, { allowDigging: false, allowPlacing: false })
  const run = (name: string, args: object) =>
    runTool(tools, name, JSON.stringify(args), new AbortController().signal, 30_000)
  return { bot, run }
}

test('chest tools move no more than is there, and close the chest', async () => {
  const moved: [number, number][] = []
  let closed = 0
  const chest = {
    close: () => closed++,
    items: () => [stack('cobblestone', 10)],
    containerItems: () => [stack('iron_ingot', 3)],
    deposit: async (type: number, _: null, n: number) => void moved.push([type, n]),
    withdraw: async (type: number, _: null, n: number) => void moved.push([type, n]),
  }
  const { run } = fakeBot('chest', [stack('cobblestone', 10)], chest)

  assert.match(await run('look_in_chest', {}), /iron_ingot×3/)
  assert.match(await run('deposit_in_chest', { item: 'cobblestone', count: 64 }), /cobblestone×10/)
  assert.match(await run('withdraw_from_chest', { item: 'iron_ingot', count: 64 }), /iron_ingot×3/)
  assert.match(await run('withdraw_from_chest', { item: 'diamond' }), /^Error: no diamond/)
  assert.deepEqual(moved.map(([, n]) => n), [10, 3])
  assert.equal(closed, 4)
})

function fakeFurnace(carried: Stack[]) {
  const slots: (Stack | null)[] = [null, null, null]
  const put: string[] = []
  const load = (slot: number) => async (type: number, _: null, n: number) => {
    const name = registry.items[type]!.name
    put.push(`${name}×${n}`)
    slots[slot] = stack(name, n)
  }
  return {
    put,
    close() {},
    items: () => carried,
    inputItem: () => slots[0],
    fuelItem: () => slots[1],
    outputItem: () => slots[2],
    putFuel: load(1),
    // Cooks instantly.
    putInput: async (type: number, meta: null, n: number) => {
      await load(0)(type, meta, n)
      slots[0] = null
      slots[2] = stack('iron_ingot', n)
    },
    takeOutput: async () => void (slots[2] = null),
  }
}

test('smelt picks the best fuel and loads only what is needed', async () => {
  const carried = [stack('oak_planks', 20), stack('coal', 5), stack('raw_iron', 10)]
  const furnace = fakeFurnace(carried)
  const { run } = fakeBot('furnace', carried, furnace)

  assert.match(await run('smelt', { item: 'raw_iron', count: 10 }), /iron_ingot×10/)
  assert.deepEqual(furnace.put, ['coal×2', 'raw_iron×10'])
})

test('smelt refuses without fuel', async () => {
  const carried = [stack('raw_iron', 1)]
  const furnace = fakeFurnace(carried)
  const { run } = fakeBot('furnace', carried, furnace)

  assert.match(await run('smelt', { item: 'raw_iron' }), /^Error: no fuel/)
  assert.deepEqual(furnace.put, [])
})

test('explore walks the distance, or stops when it sees the target', async () => {
  const { bot, run } = fakeBot('iron_ore', [], {})
  assert.match(await run('explore', { direction: 'north', distance: 40 }), /\(0, 64, -40\)/)

  bot.findBlocks = () => (bot.entity.position.x >= 16 ? [new Vec3(20, 60, -40)] : [])
  assert.match(await run('explore', { direction: 'east', lookFor: 'iron_ore' }), /\(16, 64, -40\).*Found iron_ore/)
})
