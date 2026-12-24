import { z } from 'zod'
import type { ToolSpec } from './llm.ts'

export interface Tool {
  name: string
  description: string
  input: z.ZodType
  /** Must stop promptly when the signal aborts. */
  run: (input: any, signal: AbortSignal) => Promise<string> | string
}

export function defineTool<S extends z.ZodType>(tool: {
  name: string
  description: string
  input: S
  run: (input: z.infer<S>, signal: AbortSignal) => Promise<string> | string
}): Tool {
  return tool as Tool
}

export function toSpec(tool: Tool): ToolSpec {
  const { $schema, ...parameters } = z.toJSONSchema(tool.input, { io: 'input' })
  return { type: 'function', function: { name: tool.name, description: tool.description, parameters } }
}

/** Never throws: every failure becomes a result the model can react to. */
export async function runTool(
  tools: Tool[],
  name: string,
  args: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string> {
  const tool = tools.find((t) => t.name === name)
  if (!tool) return `Error: unknown tool "${name}"`
  const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  try {
    const input = tool.input.parse(JSON.parse(args || '{}'))
    combined.throwIfAborted()
    let onAbort!: () => void
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(combined.reason)
      combined.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([tool.run(input, combined), aborted])
    } finally {
      combined.removeEventListener('abort', onAbort)
    }
  } catch (error) {
    if (signal.aborted) return 'Cancelled: a player told you to stop.'
    if (combined.aborted) return `Error: ${name} timed out. Try a smaller or closer goal.`
    return `Error: ${error instanceof Error ? error.message : String(error)}`
  }
}
