import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { describeRecipes, SMELTING } from '../src/recipes.ts'

const require = createRequire(import.meta.url)
const registry = require('prismarine-registry')('1.21.4')
const { Recipe } = require('prismarine-recipe')(registry)

test('recipes list their ingredients and whether a table is needed', () => {
  const describe = (item: string) => describeRecipes(
    item, Recipe.find(registry.itemsByName[item].id, null), (id) => registry.items[id].name,
  )
  assert.match(describe('wooden_pickaxe'), /_planks×3 \+ stick×2 -> wooden_pickaxe×1 \(needs a crafting_table\)/)
  assert.match(describe('stick'), /_planks×2 -> stick×4$/m)
  assert.match(describe('stick'), /more variants/)
  assert.match(describe('cobblestone'), /smelting cobblestone makes stone/)
  assert.match(describe('iron_ingot'), /iron_nugget×9[\s\S]*smelt raw_iron/)
  assert.equal(describe('glass'), 'smelt sand or red_sand -> glass')
  assert.equal(describe('charcoal'), 'smelt any log or wood -> charcoal')
  assert.match(describe('oak_log'), /smelting oak_log makes charcoal/)
  assert.match(describe('dirt'), /no crafting recipe and no listed smelting one/)

  // A misspelled id in the hand-kept table would never be found.
  const unknown = Object.entries(SMELTING).flat(2).filter((name) => !registry.itemsByName[name])
  assert.deepEqual(unknown, [])
})
