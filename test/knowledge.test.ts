import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CallTool } from '../src/context.ts'
import { Knowledge } from '../src/knowledge.ts'

/** Documents held in memory, with version checks like Split Brain's. */
function store() {
  const docs = new Map<string, { id: string; version: string; body: string }>()
  let writes = 0
  const call: CallTool = async (name, args) => {
    await new Promise((r) => setImmediate(r))
    const path = args.path as string
    if (name === 'get_document') {
      const doc = docs.get(path)
      if (!doc) throw new Error(`there is no document at "${path}"`)
      return { ...doc }
    }
    if (name === 'create_document') {
      if (docs.has(path)) throw new Error('MCP tool create_document failed: Conflict: taken')
      return void docs.set(path, { id: path, version: String(++writes), body: args.body as string })
    }
    const doc = docs.get(args.id as string)!
    if (doc.version !== args.version) throw new Error('Edit conflict: your change overlaps with a newer version')
    Object.assign(doc, { version: String(++writes), body: args.body })
  }
  return { call, docs, writes: () => writes, body: (name: string) => docs.get(`fleet/${name}.md`)?.body ?? '' }
}

const at = { x: 1, y: 64, z: 2 }

test('agents writing at once all get recorded, and see each other', async () => {
  const { call, body, writes } = store()
  const scout = new Knowledge('Scout', 'Minecraft', call)
  const miner = new Knowledge('Miner', 'Minecraft', call)
  await Promise.all([
    scout.village('village_plains', 100, -200, 'overworld'),
    miner.village('village_plains', 100, -200, 'overworld'),
    miner.chest('chest', at, 'overworld', [{ name: 'coal', count: 3 }, { name: 'coal', count: 2 }]),
    scout.mine({ ...at, dir: 'north', done: 4 }, new Map([['coal_ore', 2], ['stone', 9]])),
  ])
  await scout.mine({ ...at, dir: 'north', done: 9 }, new Map([['coal_ore', 1], ['iron_ore', 3]]))

  const text = body('milestones')
  assert.equal(text.match(/plains village at x=100, z=-200/g)?.length, 1)
  assert.match(text, /chest at \(1, 64, 2\) in overworld: coal×5 \(seen by Miner\)/)
  assert.equal(text.match(/Scout's mine/g)?.length, 1)
  assert.match(text, /9 steps dug; ore taken: coal_ore×3, iron_ore×3/)

  const before = writes()
  await scout.village('village_plains', 100, -200, 'overworld')
  assert.equal(writes(), before)

  await miner.tools()[1]!.run({ wishes: ['an iron pickaxe\n## Villages'] }, new AbortController().signal)
  await scout.refresh()
  assert.match(scout.digest(), /Teammates could use:\n- Miner: an iron pickaxe ## Villages/)
  assert.match(scout.digest(), /coal×5/)

  await miner.chest('chest', at, 'overworld', [])
  assert.doesNotMatch(body('milestones'), /## Chests/)
})

test('deaths carry advice, and kills come from the scoreboard', async () => {
  const { call, body } = store()
  const scout = new Knowledge('Scout', 'Minecraft', call)
  const signal = new AbortController().signal
  const death = { message: 'Scout was slain by Zombie', position: at, dimension: 'overworld', circumstances: 'night.' }
  await scout.death(death, async () => ({ role: 'assistant', content: 'Stay lit.\nCarry a sword.' }) as any, signal)
  await scout.death(death, async () => { throw new Error('no model') }, signal)
  assert.match(body('deaths'), /slain by Zombie at \(1, 64, 2\).*Avoid by: Stay lit\. Carry a sword\.\n.*Avoid by: not worked out/)
  assert.match(scout.digest(), /Scout: Scout was slain by Zombie\. Avoid by: Stay lit/)

  const stop = new AbortController()
  await scout.trackKills(async (commands) => commands.map((c) => {
    if (!c.includes('players get')) return ''
    // Ends the loop after one round.
    stop.abort()
    return c.endsWith('golem_kill_zombie') ? 'Scout has 4 [golem_kill_zombie]' : "Can't get value; none is set"
  }), stop.signal)
  assert.match(body('battle-stats'), /## Scout\n\n- total: 4\n- zombie: 4/)
})
