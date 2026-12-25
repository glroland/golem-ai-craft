import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parse } from 'yaml'
import { addAgent, identities, removeAgent } from '../deploy/agent.ts'

const values = `# Shared.
config:
  behavior: active
agents:
  miner1: &miner
    name: Miner1
    mission: |
      Dig.
  miner2: { <<: *miner, name: Miner2 }
  # other:
  #   name: Other

# Secrets.
rconSecret:
  name: golem-rcon
`
const read = (text: string) => parse(text, { merge: true })

test('an agent is added from its mission and removed again, leaving the rest as written', () => {
  const added = addAgent(values, {
    name: 'Al_fred', mission: 'Guard.\nStay close.\n', behavior: 'active', appearance: { disguise: 'wolf' }, llm: { model: 'x' },
  })
  assert.deepEqual(read(added).agents['al-fred'], {
    enabled: true, name: 'Al_fred', mission: 'Guard.\nStay close.\n', appearance: { disguise: 'wolf' },
  })
  assert.match(added, /\n\n# Secrets\.\nrconSecret:/)
  assert.equal(removeAgent(added, 'al-fred'), values)
  assert.throws(() => addAgent(values, { name: 'Miner2', mission: 'x' }), /already an agent/)
  assert.throws(() => removeAgent(values, 'nobody'), /no agent/)
})

test('removing an agent others copy from, or the last one, keeps the file valid', () => {
  const one = removeAgent(values, 'miner1')
  assert.deepEqual(read(one).agents, { miner2: { name: 'Miner2', mission: 'Dig.\n' } })
  const none = removeAgent(one, 'miner2')
  assert.deepEqual(read(none).agents, {})
  assert.equal(read(addAgent(none, { name: 'Scout', mission: 'Look.' })).agents.scout.name, 'Scout')
})

test('an added agent gets an identity of its own where context is shared', () => {
  const shared = values.replace('  behavior: active\n', '  context: { domain: Minecraft }\n')
  assert.equal(identities(addAgent(shared, { name: 'Al_fred', mission: 'x' }))['al-fred'], 'golem-al-fred')
})

test('each agent signs in as the shared name unless it has its own', () => {
  const yaml = 'config: { context: { agent: golem-dev } }\nagents:\n  a: { name: A }\n  b: { name: Bee, context: { agent: golem-2 } }\n'
  assert.deepEqual(identities(yaml), { a: 'golem-dev', b: 'golem-2' })
  assert.deepEqual(identities('config: {}\nagents:\n  a: { name: A }\n'), {})
})
