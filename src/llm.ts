import OpenAI from 'openai'
import type { Config } from './config.ts'

export type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam
export type ToolSpec = OpenAI.Chat.Completions.ChatCompletionTool
export type Reply = OpenAI.Chat.Completions.ChatCompletionMessage

export type Complete = (messages: Message[], tools: ToolSpec[], signal: AbortSignal) => Promise<Reply>

export function createLlm(config: Config): Complete {
  const { baseURL, model, apiKeyEnv, temperature, extraBody } = config.llm
  const client = new OpenAI({
    baseURL,
    apiKey: (apiKeyEnv && process.env[apiKeyEnv]) || 'not-needed',
    timeout: 120_000,
  })
  return async (messages, tools, signal) => {
    const response = await client.chat.completions.create(
      { ...extraBody, model, messages, ...(tools.length && { tools }), ...(temperature !== undefined && { temperature }) },
      { signal },
    )
    const reply = response.choices[0]?.message
    if (!reply) throw new Error('LLM returned no choices')
    return reply
  }
}
