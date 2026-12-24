import type { Recipe } from 'prismarine-recipe'

/**
 * What a furnace makes, and from what. The game data has no furnace recipes, so this is kept by
 * hand and lists only the common ones. Any log or wood also makes charcoal.
 */
export const SMELTING: Record<string, string[]> = {
  iron_ingot: ['raw_iron', 'iron_ore', 'deepslate_iron_ore'],
  gold_ingot: ['raw_gold', 'gold_ore', 'deepslate_gold_ore'],
  copper_ingot: ['raw_copper', 'copper_ore', 'deepslate_copper_ore'],
  netherite_scrap: ['ancient_debris'],
  glass: ['sand', 'red_sand'],
  stone: ['cobblestone'],
  smooth_stone: ['stone'],
  cracked_stone_bricks: ['stone_bricks'],
  deepslate: ['cobbled_deepslate'],
  smooth_sandstone: ['sandstone'],
  smooth_quartz: ['quartz_block'],
  smooth_basalt: ['basalt'],
  brick: ['clay_ball'],
  terracotta: ['clay'],
  nether_brick: ['netherrack'],
  sponge: ['wet_sponge'],
  green_dye: ['cactus'],
  lime_dye: ['sea_pickle'],
  dried_kelp: ['kelp'],
  popped_chorus_fruit: ['chorus_fruit'],
  cooked_beef: ['beef'],
  cooked_porkchop: ['porkchop'],
  cooked_chicken: ['chicken'],
  cooked_mutton: ['mutton'],
  cooked_rabbit: ['rabbit'],
  cooked_cod: ['cod'],
  cooked_salmon: ['salmon'],
  baked_potato: ['potato'],
}
const LOG = /_(log|wood|stem|hyphae)$/

/** How to get an item from a furnace, and what a furnace turns it into. */
function describeSmelting(item: string): string[] {
  const lines: string[] = []
  if (item === 'charcoal') lines.push('smelt any log or wood -> charcoal')
  const from = SMELTING[item]
  if (from) lines.push(`smelt ${from.join(' or ')} -> ${item}`)
  const into = LOG.test(item) ? 'charcoal' : Object.keys(SMELTING).find((out) => SMELTING[out]!.includes(item))
  if (into) lines.push(`smelting ${item} makes ${into}`)
  return lines
}

/** The ways to craft or smelt an item, one line each, with what each takes. */
export function describeRecipes(item: string, recipes: Recipe[], nameOf: (id: number) => string): string {
  const smelting = describeSmelting(item)
  if (!recipes.length) {
    return smelting.join('\n') ||
      `${item} has no crafting recipe and no listed smelting one; it may be mined, traded or dropped.`
  }
  const lines = [...new Set(recipes.map((recipe) => {
    // "delta" is the change to the inventory: ingredients are negative.
    const needs = recipe.delta.filter((d) => d.count < 0).map((d) => `${nameOf(d.id)}×${-d.count}`)
    const table = recipe.requiresTable ? ' (needs a crafting_table)' : ''
    return `${needs.join(' + ')} -> ${item}×${recipe.result.count}${table}`
  }))]
  // Things such as sticks have one recipe per kind of wood.
  const more = lines.length > 8 ? `\nand ${lines.length - 8} more variants` : ''
  return [lines.slice(0, 8).join('\n') + more, ...smelting].join('\n')
}
