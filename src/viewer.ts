/**
 * Browser view of what the bot sees, served with prismarine-viewer's page. That page draws nothing
 * newer than 1.21.4, so blocks are translated to it here before they are sent. It also draws only
 * y 0-255, so everything is sent LIFT blocks higher, which shows the world from -64 to 191.
 * The view is read-only and has no sign-in.
 */
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Bot } from 'mineflayer'

const require = createRequire(import.meta.url)
const DRAWN = '1.21.4'
const LIFT = 64
const HEIGHT = 256

type Position = { x: number; y: number; z: number }
type Container = { value?: number; palette?: number[]; data?: { get(i: number): number; set(i: number, v: number): void }; toJson(): string }
type Property = { name: string; type: string; num_values: number; values?: string[] }
type Drawn = { minStateId: number; defaultState: number; states?: Property[] }
type Section = { data: Container; solidBlockCount: number }
type Column = { minY?: number; sections: Section[]; toJson(): string }

const lift = <T extends Position>(p: T) => ({ x: p.x, y: p.y + LIFT, z: p.z })

/** Rewrites block states and columns of one Minecraft version into those the page can draw. */
export function translator(version: string) {
  const Source = require('prismarine-block')(version)
  const Target = require('prismarine-block')(DRAWN)
  const TargetColumn = require('prismarine-chunk')(DRAWN)
  const { fromJson, IndirectPaletteContainer } = require('prismarine-chunk/src/pc/common/PaletteContainer')
  const BitArray = require('prismarine-chunk/src/pc/common/BitArrayNoSpan')
  const source = require('minecraft-data')(version)
  const target = require('minecraft-data')(DRAWN)
  const states = new Map<number, number>()

  function state(id: number): number {
    let mapped = states.get(id)
    if (mapped === undefined) {
      const block = Source.fromStateId(id, 0)
      const drawn = target.blocksByName[block.name]
      if (drawn) mapped = withProperties(drawn, block.getProperties())
      // A block added since: something solid stays visible, a plant or decoration is left out.
      else mapped = source.blocksByName[block.name]?.boundingBox === 'block' ? (target.blocksByName.stone.defaultState as number) : 0
      states.set(id, mapped)
    }
    return mapped
  }

  /** The block's state with these properties. A value 1.21.4 lacks keeps the default. */
  function withProperties(block: Drawn, properties: Record<string, unknown>): number {
    let rest = block.defaultState - block.minStateId
    let step = 1
    let id = block.minStateId
    for (const { name, type, num_values, values } of [...(block.states ?? [])].reverse()) {
      const value = properties[name]
      // Booleans count true first.
      const index = type === 'bool' ? (value === undefined ? -1 : value ? 0 : 1)
        : values ? values.indexOf(String(value)) : Number(value ?? -1)
      id += step * (index >= 0 && index < num_values ? index : rest % num_values)
      rest = Math.floor(rest / num_values)
      step *= num_values
    }
    return id
  }

  function container(original: Container): Container {
    if (original.palette || original.value !== undefined) {
      const copy: Container = fromJson(original.toJson())
      if (copy.palette) copy.palette = copy.palette.map(state)
      else copy.value = state(copy.value!)
      return copy
    }
    // A section without a palette of its own comes out of toJson and fromJson empty, so give it one.
    const palette = new Map<number, number>()
    const data = new BitArray({ bitsPerValue: 12, capacity: 4096 })
    for (let i = 0; i < 4096; i++) {
      const id = state(original.data!.get(i))
      if (!palette.has(id)) palette.set(id, palette.size)
      data.set(i, palette.get(id))
    }
    return new IndirectPaletteContainer({ data, palette: [...palette.keys()], maxBits: 12 })
  }

  function column(original: Column): Column {
    const lifted = new TargetColumn({ minY: 0, worldHeight: HEIGHT })
    // Biomes only tint grass and leaves; plains everywhere avoids mapping them too.
    for (const biome of lifted.biomes) biome.data.value = target.biomesByName.plains.id
    original.sections.forEach((section, i) => {
      const at = ((original.minY ?? 0) + LIFT) / 16 + i
      if (at < 0 || at >= HEIGHT / 16) return
      const { solidBlockCount } = section
      lifted.sections[at] = new TargetColumn.section({ data: container(section.data), solidBlockCount })
    })
    return lifted
  }

  return { state, column }
}

export const publicDir = () => join(dirname(require.resolve('prismarine-viewer/package.json')), 'public')

/**
 * The page's drawing script, mended: it takes every block with "air" in its name for air, so stairs
 * are not drawn.
 */
export async function drawingScript(): Promise<string> {
  const script = await readFile(join(publicDir(), 'worker.js'), 'utf8')
  return script.replace('.name.includes("air"))return[]', '.name.endsWith("air"))return[]')
}

type Event = { pos?: Position; stateId?: number }

/** Serves the view on the port until the returned function is called. */
export function startViewer(bot: Bot, { port, firstPerson, viewDistance }: { port: number; firstPerson: boolean; viewDistance: number }) {
  const express = require('express')
  const compression = require('compression')
  const { Server } = require('socket.io')
  const { WorldView } = require('prismarine-viewer/viewer/lib/worldView')
  const translate = translator(bot.version)

  const app = express()
  app.use(compression())
  // It is large, so read it once, when someone first looks.
  let script: Promise<string> | undefined
  app.get('/worker.js', (_request: unknown, response: any, next: (error: unknown) => void) => {
    script ??= drawingScript()
    script.then((text) => response.type('js').send(text), next)
  })
  app.use(express.static(publicDir()))
  const http = createServer(app)
  const io = new Server(http)

  const world = {
    async getColumnAt(position: Position) {
      // bot.world is replaced on a dimension change, so look it up every time.
      const column = await (bot.world as unknown as { getColumnAt(p: Position): Column | undefined }).getColumnAt(position)
      return column && translate.column(column)
    },
  }

  io.on('connection', (socket: any) => {
    const emitter = {
      on: () => {}, // clicks in the page are ignored
      emit(event: string, data: Event) {
        const moved = data.pos ? { ...data, pos: lift(data.pos) } : data
        socket.emit(event, event === 'blockUpdate' ? { ...moved, stateId: translate.state(data.stateId!) } : moved)
      },
    }
    socket.emit('version', DRAWN)
    const view = new WorldView(world, viewDistance, bot.entity.position, emitter)
    const move = () => {
      const { position, yaw, pitch } = bot.entity
      socket.emit('position', { pos: lift(position), yaw, addMesh: true, ...(firstPerson && { pitch }) })
      void view.updatePosition(position)
    }
    bot.on('move', move)
    view.listenToBot(bot)
    void view.init(bot.entity.position).then(move)
    socket.on('disconnect', () => {
      bot.removeListener('move', move)
      view.removeListenersFromBot(bot)
    })
  })

  // A port in use costs the view, not the agent.
  http.on('error', (error) => console.error(`[viewer] ${error.message}`))
  http.listen(port, () => console.log(`[viewer] http://localhost:${port} (${firstPerson ? 'first person' : "bird's eye"})`))
  return () => void io.close()
}
