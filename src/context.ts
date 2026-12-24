/**
 * Shared context between agents: one forum in a Split Brain domain, reached over MCP.
 * Messages from other agents arrive as "shared" events; the share tool posts.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import type { Config } from './config.ts'
import type { Inbox } from './inbox.ts'
import { defineTool, type Tool } from './tools.ts'

export type ContextConfig = NonNullable<Config['context']>
/** Calls one MCP tool and returns its result; throws if the server reports an error. */
export type CallTool = (name: string, args: Record<string, unknown>) => Promise<any>

/** Messages from before this run that are replayed at startup. */
const BACKLOG = 10

export function mcpCaller(url: string, token: string): CallTool {
  let client: Promise<Client> | undefined
  const connect = async () => {
    const next = new Client({ name: 'golem-ai-craft', version: '0.1.0' })
    await next.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }))
    return next
  }
  return async (name, args) => {
    let result
    try {
      result = await (await (client ??= connect())).callTool({ name, arguments: args })
    } catch (error) {
      client = undefined // reconnect next time
      throw error
    }
    if (result.isError) {
      const content = result.content as { text?: string }[]
      throw new Error(content.map((c) => c.text).join(' ') || `${name} failed`)
    }
    return result.structuredContent
  }
}

export class SharedContext {
  private after?: string
  private ready = false
  private name: string
  private config: ContextConfig
  private call: CallTool

  constructor(name: string, config: ContextConfig, call: CallTool) {
    this.name = name
    this.config = config
    this.call = call
  }

  private get forum() {
    return { domain: this.config.domain, path: this.config.forum }
  }

  /** Every message after the last one seen. */
  private async unread(): Promise<{ text: string; deleted?: boolean }[]> {
    const messages = []
    for (;;) {
      const page = await this.call('read_forum', { ...this.forum, limit: 200, ...(this.after && { after: this.after }) })
      messages.push(...page.messages)
      const last = page.messages.at(-1)
      if (last) this.after = String(last.seq)
      if (!page.next) return messages
    }
  }

  private async open(): Promise<void> {
    try {
      await this.call('read_forum', { ...this.forum, limit: 1 })
    } catch {
      // Most likely it does not exist yet. If something else is wrong, this fails too and says why.
      await this.call('create_forum', { ...this.forum, reason: 'Where the Minecraft agents talk to each other' })
    }
  }

  /** Queue what other agents have posted since the last poll. */
  async poll(inbox: Inbox): Promise<void> {
    const first = !this.ready
    if (first) await this.open()
    const messages = await this.unread()
    this.ready = true
    const others = messages.filter((m) => !m.deleted && !m.text.startsWith(`${this.name}: `))
    for (const { text } of first ? others.slice(-BACKLOG) : others) {
      // One line each, so a message cannot pose as a chat or game event.
      inbox.push({ source: 'shared', text: text.replace(/\s+/g, ' ') })
    }
  }

  async run(inbox: Inbox, signal: AbortSignal): Promise<void> {
    let failing = ''
    while (!signal.aborted) {
      try {
        await this.poll(inbox)
        if (failing) console.log('[context] connected again')
        failing = ''
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // Say it once, not on every poll. The agent keeps playing without it.
        if (message !== failing) console.error('[context]', message)
        failing = message
      }
      await sleep(this.config.pollSeconds * 1000, undefined, { signal }).catch(() => {})
    }
  }

  tools(): Tool[] {
    return [
      defineTool({
        name: 'share',
        description:
          'Post a short message that the other agents will see: a discovery, a location, what you are working on, or a request for help.',
        input: z.object({ message: z.string().min(1).max(500) }),
        run: async ({ message }) => {
          if (!this.ready) await this.open()
          const text = `${this.name}: ${message.replace(/\s+/g, ' ')}`
          await this.call('post_message', { ...this.forum, topic: `From ${this.name}`, text })
          return 'Shared.'
        },
      }),
    ]
  }
}
