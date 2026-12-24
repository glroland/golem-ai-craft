/**
 * Shared context between agents: one forum in a Split Brain domain, reached over MCP.
 * Messages from other agents arrive as "shared" events; the share tool posts.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { describeToken, explain, PermanentError, type TokenSource } from './auth.ts'
import type { Config } from './config.ts'
import type { Inbox } from './inbox.ts'
import { defineTool, type Tool } from './tools.ts'

export type ContextConfig = NonNullable<Config['context']>
/** Calls one MCP tool and returns its result; throws if the server reports an error. */
export type CallTool = (name: string, args: Record<string, unknown>) => Promise<any>

/** Messages from before this run that are replayed at startup. */
const BACKLOG = 10

const REFUSED = /token was refused|unauthorized|HTTP 401/i
const DENIED = /not allowed to do this|Not found, or you have no access|HTTP 40[34]/i

/** One MCP session per token: a renewed token means a new connection. A 401 gets one retry. */
export function mcpCaller(url: string, tokens: TokenSource): CallTool {
  let session: { token: string; client: Promise<Client> } | undefined
  const connect = async (token: string) => {
    const next = new Client({ name: 'golem-ai-craft', version: '0.1.0' })
    await next.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }))
    const server = next.getServerVersion()
    console.log(`[context] connected to ${url} (${server?.name} ${server?.version})`)
    return next
  }
  const drop = (old: typeof session) => {
    if (session === old) session = undefined
    void old?.client.then((c) => c.close()).catch(() => {})
  }
  const attempt = async (token: string, name: string, args: Record<string, unknown>) => {
    if (session && session.token !== token) drop(session)
    const current = (session ??= { token, client: connect(token) })
    let step = 'connecting to the MCP server'
    let result
    try {
      const client = await current.client
      step = `MCP tool ${name}`
      result = await client.callTool({ name, arguments: args })
    } catch (error) {
      drop(current) // reconnect next time
      throw new Error(`${step} at ${url} failed: ${explain(error)}`, { cause: error })
    }
    if (result.isError) {
      const content = result.content as { text?: string }[]
      throw new Error(`${step} at ${url} failed: ${content.map((c) => c.text).join(' ') || 'no reason given'}`)
    }
    return result.structuredContent
  }
  return async (name, args) => {
    for (let retried = false; ; retried = true) {
      const token = await tokens.get()
      try {
        return await attempt(token, name, args)
      } catch (error) {
        const { message } = error as Error
        if (DENIED.test(message)) throw new PermanentError(`${message} Ask the Split Brain owner.`)
        if (!REFUSED.test(message)) throw error
        if (retried) throw new PermanentError(`${message} [token sent: ${describeToken(token)}]`)
        console.log(`[context] ${message} Getting a new token and retrying once.`)
        tokens.invalidate(token)
        drop(session)
      }
    }
  }
}

export class SharedContext {
  private after?: string
  private ready = false
  /** Why shared context was given up on, until a restart. */
  private stopped?: string
  private name: string
  private config: ContextConfig
  private call: CallTool

  constructor(name: string, config: ContextConfig, call: CallTool) {
    this.name = name
    this.config = config
    this.call = call
  }

  /** The Split Brain identity in use, for logs: access is granted to this name. */
  private get identity(): string {
    return `agent ${this.config.agent} (client split-brain-agent-${this.config.agent})`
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
    } catch (error) {
      if (/not allowed/i.test((error as Error).message)) throw error // a 403: creating would be refused too
      console.log(`[context] could not read the forum, trying to create it: ${(error as Error).message}`)
      // Most likely it does not exist yet. If something else is wrong, this fails too and says why.
      await this.call('create_forum', { ...this.forum, reason: 'Where the Minecraft agents talk to each other' })
    }
  }

  /** Queue what other agents have posted since the last poll. */
  async poll(inbox: Inbox): Promise<void> {
    const first = !this.ready
    if (first) await this.open()
    const messages = await this.unread()
    if (first) console.log(`[context] forum ${this.config.domain}/${this.config.forum} is ready for ${this.identity}`)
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
        const message = `as ${this.identity} in domain ${this.config.domain}, forum ${this.config.forum}: ${error instanceof Error ? error.message : String(error)}`
        if (error instanceof PermanentError) {
          this.stopped = message
          console.error(`[context] ${message}\n[context] giving up on shared context; fix this and restart`)
          return
        }
        // Say it once, not on every poll. The agent keeps playing without it.
        if (message !== failing) console.error(`[context] ${message} (retrying every ${this.config.pollSeconds}s)`)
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
          if (this.stopped) throw new Error(`shared context is off: ${this.stopped}`)
          if (!this.ready) await this.open()
          const text = `${this.name}: ${message.replace(/\s+/g, ' ')}`
          await this.call('post_message', { ...this.forum, topic: `From ${this.name}`, text })
          return 'Shared.'
        },
      }),
    ]
  }
}
