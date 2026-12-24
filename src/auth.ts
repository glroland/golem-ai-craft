/**
 * Access tokens for Split Brain: the OAuth 2.0 client credentials grant against Keycloak. The secret
 * goes only to Keycloak, tokens stay in memory, and neither is ever logged.
 */
import { readFile } from 'node:fs/promises'

/** Trying again will not help: the owner has to fix a credential or a permission. */
export class PermanentError extends Error {}

export interface TokenSource {
  /** The current token, or a new one when it is close to expiring. */
  get(): Promise<string>
  /** Forget a token the server refused. */
  invalidate(token: string): void
}

/** Renew this long before expiry. */
const MARGIN_SECONDS = 300

/** What can safely be logged about a token: its shape and, for a JWT, who it is for and until when. */
export function describeToken(token: string, now = Date.now()): string {
  const parts = token.split('.')
  if (parts.length === 3) {
    try {
      const { iss, azp, aud, exp } = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString())
      const expiry = typeof exp === 'number'
        ? `${exp * 1000 < now ? 'EXPIRED' : 'expires'} ${new Date(exp * 1000).toISOString()}`
        : 'no expiry'
      return `JWT for client ${azp ?? '?'}, issuer ${iss ?? '?'}, audience ${[aud ?? '?'].flat().join(' ')}, ${expiry}`
    } catch {
      // Not readable as a JWT after all.
    }
  }
  return `${token.length} characters, not a JWT`
}

/** An error's message with the HTTP status and network cause, which the message alone often omits. */
export function explain(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const { code } = error as { code?: unknown }
  const cause = error.cause instanceof Error
    ? (error.cause as NodeJS.ErrnoException).code ?? error.cause.message
    : undefined
  const status = typeof code === 'number' && code >= 400 ? `HTTP ${code}: ` : ''
  return `${status}${error.message.slice(0, 500)}${cause ? ` (${cause})` : ''}`
}

export function clientCredentials(
  options: { keycloakUrl: string; realm: string; clientId: string; secretFile: string },
  now = Date.now,
): TokenSource {
  const { keycloakUrl, realm, clientId, secretFile } = options
  const endpoint = `${keycloakUrl.replace(/\/+$/, '')}/realms/${encodeURIComponent(realm)}/protocol/openid-connect/token`
  let cached: { token: string; renewAt: number } | undefined
  let pending: Promise<string> | undefined

  async function request(): Promise<string> {
    // Read each time, so a replaced secret is picked up.
    const secret = await readFile(secretFile, 'utf8').then((s) => s.replace(/[\r\n]/g, ''), (error) => {
      throw new PermanentError(`cannot read the client secret: ${(error as Error).message}`)
    })
    if (!secret) throw new PermanentError(`the client secret file ${secretFile} is empty`)

    console.log(`[context] requesting a token for ${clientId} from ${endpoint}`)
    let response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret }),
        redirect: 'error', // never send the secret anywhere else
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      throw new Error(`could not reach Keycloak at ${endpoint}: ${explain(error)}`)
    }
    const body = await response.json().catch(() => ({})) as Record<string, unknown>
    const { access_token: token, expires_in: lifetime } = body
    if (!response.ok || typeof token !== 'string' || typeof lifetime !== 'number') {
      // Only Keycloak's error fields: the rest of a reply could hold a token.
      const why = [body.error, body.error_description].filter(Boolean).join(': ') || 'no token in the reply'
      const message = `Keycloak at ${endpoint} gave ${clientId} no token: HTTP ${response.status} ${why}`
      throw [400, 401, 403, 404].includes(response.status) ? new PermanentError(message) : new Error(message)
    }
    cached = { token, renewAt: now() + Math.max(lifetime - MARGIN_SECONDS, lifetime / 2) * 1000 }
    console.log(`[context] got a token: ${describeToken(token, now())}`)
    return token
  }

  return {
    async get() {
      if (cached && now() < cached.renewAt) return cached.token
      return pending ??= request().finally(() => (pending = undefined))
    },
    invalidate(token) {
      if (cached?.token === token) cached = undefined
    },
  }
}
