/**
 * Everything that can prompt the agent goes through here.
 */
export interface AgentEvent {
  source: 'chat' | 'whisper' | 'game' | 'autonomy' | 'shared'
  from?: string
  text: string
}

export class Inbox {
  private queue: AgentEvent[] = []
  private wake?: () => void
  /** Told about each event as it arrives, to interrupt work that is under way. */
  onPush?: ((event: AgentEvent) => void) | undefined

  push(event: AgentEvent): void {
    this.queue.push(event)
    this.onPush?.(event)
    this.wake?.()
  }

  drain(): AgentEvent[] {
    return this.queue.splice(0)
  }

  /** Resolves when an event is queued, or after timeoutMs. */
  wait(timeoutMs?: number): Promise<void> {
    if (this.queue.length) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(done, timeoutMs)
      const self = this
      function done() {
        clearTimeout(timer)
        self.wake = undefined
        resolve()
      }
      this.wake = done
    })
  }
}

export function formatEvent(e: AgentEvent): string {
  if (e.source === 'chat') return `[chat] <${e.from}> ${e.text}`
  if (e.source === 'whisper') return `[whisper from ${e.from}] ${e.text}`
  return `[${e.source}] ${e.text}`
}
