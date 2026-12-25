import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import pathfinderPkg from 'mineflayer-pathfinder'
import prismarineBlock from 'prismarine-block'
import prismarineRegistry from 'prismarine-registry'
import { Vec3 } from 'vec3'
import { passDoors } from '../src/doors.ts'

const { pathfinder, Movements, goals } = pathfinderPkg
// It comes with mineflayer and has no types.
const { Physics, PlayerState } = createRequire(import.meta.url)('prismarine-physics')
const registry = (prismarineRegistry as any)('1.21.4')
const Block = (prismarineBlock as any)(registry)

function state(name: string, wanted: Record<string, string> = {}): number {
  const def = registry.blocksByName[name]
  for (let id = def.minStateId; id <= def.maxStateId; id++) {
    const has = Block.fromStateId(id, 0).getProperties()
    if (Object.entries(wanted).every(([k, v]) => String(has[k]) === v)) return id
  }
  throw new Error(`no such state of ${name}`)
}

/** A floor with a wall across it at z=3, and a doorway at x=0. */
function world(doorway: (half: 'lower' | 'upper', open: boolean) => [string, Record<string, string>]) {
  let open = false
  const toggles: boolean[] = []
  const blockAt = (at: Vec3) => {
    const p = at.floored()
    let id = state('air')
    if (p.y < 64) id = state('stone')
    else if (p.z === 3 && p.x === 0 && p.y < 66) id = state(...doorway(p.y === 64 ? 'lower' : 'upper', open))
    else if (p.z === 3 && p.y < 67) id = state('stone')
    else if (Math.abs(p.x) > 6 || p.z < -2 || p.z > 9) id = state(p.y < 67 ? 'stone' : 'air')
    const block = Block.fromStateId(id, 0)
    block.position = p
    return block
  }
  const bot: any = Object.assign(new EventEmitter(), {
    registry,
    version: '1.21.4',
    game: { minY: 0, height: 256, dimension: 'overworld' },
    world: { getBlock: blockAt, raycast: () => null },
    blockAt,
    entities: {},
    inventory: { items: () => [], slots: [] },
    entity: {
      position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), yaw: 0, pitch: 0,
      onGround: true, isInWater: false, isInLava: false, isInWeb: false, effects: [], attributes: {},
    },
    jumpTicks: 0,
    jumpQueued: false,
    fireworkRocketDuration: 0,
    controlState: { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false },
    setControlState: (name: string, value: boolean) => { bot.controlState[name] = value },
    getControlState: (name: string) => bot.controlState[name],
    clearControlStates: () => { for (const k of Object.keys(bot.controlState)) bot.controlState[k] = false },
    look: async (yaw: number, pitch: number) => Object.assign(bot.entity, { yaw, pitch }),
    lookAt: async () => {},
    stopDigging: () => {},
    activateBlock: async () => {
      open = !open
      toggles.push(open)
    },
  })
  bot.physics = Physics(registry, bot.world)
  bot.loadPlugin = (plugin: (b: any) => void) => plugin(bot)
  bot.loadPlugin(pathfinder)
  const movements = new Movements(bot)
  movements.canDig = false
  movements.scafoldingBlocks = []
  movements.allow1by1towers = false
  movements.allowParkour = false
  passDoors(bot, movements)
  bot.pathfinder.setMovements(movements)

  /** Run the game until the goal is reached, or give up after half a minute of it. */
  const walk = async (z: number) => {
    bot.pathfinder.setGoal(new goals.GoalBlock(0, 64, z))
    for (let tick = 0; tick < 600 && bot.pathfinder.goal; tick++) {
      bot.emit('physicsTick')
      const player = new PlayerState(bot, bot.controlState)
      bot.physics.simulatePlayer(player, bot.world).apply(bot)
      // Game time runs faster than the clock here; doors are not asked twice within a moment of it.
      await new Promise((r) => setTimeout(r, 1))
    }
    return bot.entity.position.floored() as Vec3
  }
  return { bot, walk, toggles }
}

for (const [name, doorway] of Object.entries({
  door: (half: string, open: boolean) => ['oak_door', { half, facing: 'south', hinge: 'left', open: String(open) }],
  'fence gate': (half: string, open: boolean) =>
    half === 'lower' ? ['oak_fence_gate', { facing: 'south', open: String(open) }] : ['air', {}],
} as Record<string, Parameters<typeof world>[0]>)) {
  test(`walks through a closed ${name}, opening it and closing it behind`, async () => {
    const { walk, toggles } = world(doorway)
    assert.deepEqual(await walk(7), new Vec3(0, 64, 7))
    assert.deepEqual(toggles, [true, false])
  })
}

test('an iron door is still a wall', async () => {
  const { walk, toggles } = world((half) => ['iron_door', { half, open: 'false' }])
  assert.ok((await walk(7)).z < 3)
  assert.deepEqual(toggles, [])
})
