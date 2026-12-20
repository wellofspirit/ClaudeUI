/**
 * OpencodeAuthProvider — EngineAuthProvider for the 'opencode' engine, on
 * opencode 2.x (ADR-097 §5).
 *
 * 2.x keeps credentials in its database behind `/api/credential`, and the data
 * dir is shared with the user's own opencode. Every write here goes through
 * {@link opencodeCredentialStore}, which owns ClaudeUI's `cred_claudeui_*`
 * rows: an API key is vended as the next generation and made active, and every
 * automatic removal (`removeVendorKey`, the ChatGPT sign-in) deletes ClaudeUI's
 * rows only and gives the slot back to the user's previously active credential.
 * The one wide verb is `removeVendorAuth`, an explicit user Remove: it deletes
 * every row opencode holds for the provider. Nothing is written to `auth.json`,
 * and nothing is recycled: 2.x applies a credential change to the next request.
 *
 * probe() merges `GET /api/integration` (every integration with its methods
 * and connections), `GET /api/provider` (the usable ones) and the credential
 * snapshot (which row each integration uses, never its value). OAuth sign-ins
 * run on opencode's own integration flows (`/api/integration/{id}/connect/oauth`):
 * ClaudeUI owns the vendor row they create. Shared identities are opencode's.
 *
 * Degrades to {} on any failure — opencode is optional.
 */

import { opencodeServerManager, type ServerConnection } from '../opencode/OpencodeServerManager'
import { READ_LINGER_MS } from '../opencode/read-linger'
import { OpencodeClient } from '../opencode/OpencodeClient'
import { opencodeCredentialStore } from '../opencode/opencode-credentials'
import { identityOnly, vendorAuthMethods, type VendorMethod } from '../opencode/vendor-auth-methods'
import {
  CHATGPT_INTEGRATION_ID,
  credentialTypes,
  type ClaudeuiTokenCheck,
  type VendedChatgpt
} from '../opencode/credential-store'
import type { Integration_Info } from '../opencode/protocol-v2/openapi'
import { PERSISTED_SESSIONS_DIR } from '../services/persisted-sessions-dir'
import { invalidateOpencodeModelCache } from '../opencode/model-discovery'
import { logger } from '../services/logger'
import { logSafeError } from '../services/redact-secrets'
import { removalCaller } from './removal-caller'
import type {
  VendorAuthMap,
  VendorAuthOption,
  VendorOAuthAttempt,
  AccountRef,
  AuthState
} from '../../shared/types'
import { nativeAccountKey, type AccountIdentity } from '../../shared/account-key'
import type { EngineAuthProvider } from './EngineAuthProvider'
import { FREE_OPENCODE_VENDOR_IDS } from '../../shared/engine-meta'
import type { ChatgptCredentialInput } from './vault/CredentialSync'

/** Auth calls run no turn: never wait for the hosted MCP tools (S2 readiness). */
const NO_TURN = { waitForHostedTools: false, lingerMs: READ_LINGER_MS } as const

/** How often an `auto` OAuth attempt (loopback / device code) is polled. */
export const OAUTH_POLL_MS = 1000

function authOption(method: VendorMethod): VendorAuthOption {
  if (method.type === 'oauth') {
    const prompts = (method.form ?? [])
      .filter((field) => !(field as { hidden?: boolean }).hidden)
      .map((field) => {
        const f = field as { key: string; title?: string; options?: unknown[]; type?: string }
        return { type: f.options ? 'select' : 'text', key: f.key, message: f.title ?? f.key }
      })
    return { type: 'oauth', label: method.label, ...(prompts.length > 0 ? { prompts } : {}) }
  }
  return { type: 'api', label: method.label || 'API key' }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

interface OauthHold {
  conn: ServerConnection
  client: OpencodeClient
  vendorId: string
  attemptID: string
  mode: 'auto' | 'code'
  expires: number
  expiryTimer?: ReturnType<typeof setTimeout>
  released: boolean
  /** The attempt's one-off label and the row active before it (provenance, S7 follow-up). */
  signin: { label: string; previousActive?: string }
}

export class OpencodeAuthProvider implements EngineAuthProvider {
  /** Cached probe result, dropped on every credential change ClaudeUI makes. */
  private cachedVendorMap: VendorAuthMap | null = null
  /** Global probe only. Live turns supply their own location's answer. */
  private identityProviders = new Set<string>()

  /**
   * The server an OAuth attempt lives in, held from authorize to callback: the
   * attempt (PKCE state, a loopback listener) is in THAT process.
   */
  private oauthHold: OauthHold | null = null

  constructor() {
    // The model catalogs subscribe on their own (model-discovery.ts).
    opencodeCredentialStore.onChange(() => this.invalidateCache())
  }

  // ── EngineAuthProvider ───────────────────────────────────────────────────────

  async probe(): Promise<VendorAuthMap> {
    if (this.cachedVendorMap) return this.cachedVendorMap
    const result = await this.fetchVendorMap()
    this.cachedVendorMap = result
    return result
  }

  /** One read of integrations + usable providers + credential snapshot; {} on failure. */
  private async fetchVendorMap(): Promise<VendorAuthMap> {
    try {
      const [{ integrations, providers }, snapshot] = await Promise.all([
        this.withClient(async (client) => ({
          integrations: await client.integrations(),
          providers: await client.providers()
        })),
        opencodeCredentialStore.snapshot().catch(() => opencodeCredentialStore.cachedSnapshot())
      ])
      const usable = new Map(providers.map((p) => [p.id, p]))
      const identities = new Set<string>()
      const map: VendorAuthMap = {}
      const entry = (vendorId: string, integration: Integration_Info | undefined) => {
        const isFree = FREE_OPENCODE_VENDOR_IDS.has(vendorId)
        const provider = usable.get(vendorId)
        if (provider?.experimental?.identity !== undefined || identityOnly(integration, provider))
          identities.add(vendorId)
        const integrationID = provider?.integrationID ?? vendorId
        const configured = usable.has(vendorId) || (integration?.connections.length ?? 0) > 0
        const state = snapshot?.integrations.get(integrationID)
        const authState: AuthState = isFree || configured ? 'authenticated' : 'unauthenticated'
        let billingType: 'subscription' | 'apiKey' | 'free' | 'unknown'
        if (isFree) billingType = 'free'
        else if (identities.has(vendorId) || state?.activeType === 'external')
          billingType = 'unknown' // an external credential source: neither a key nor a sign-in
        else if (state?.activeType)
          billingType = state.activeType === 'oauth' ? 'subscription' : 'apiKey'
        else if (!configured) billingType = 'unknown'
        else {
          // Configured without a stored row (an env key, a config key): the
          // methods it offers are the only hint left.
          const methods = integration?.methods ?? []
          const oauth =
            integration && vendorAuthMethods(integration).some((m) => m.type === 'oauth')
          const key = methods.some((m) => m.type === 'key' || m.type === 'env')
          const external = methods.some((m) => m.type === 'external')
          billingType =
            external && !oauth && !key ? 'unknown' : oauth && !key ? 'subscription' : 'apiKey'
        }
        map[vendorId] = { authState, billingType }
      }
      for (const integration of integrations) entry(integration.id, integration)
      for (const providerId of usable.keys()) if (!map[providerId]) entry(providerId, undefined)
      this.identityProviders = identities
      return map
    } catch (err) {
      logger.warn('OpencodeAuth', `probe() failed (opencode optional): ${errText(err)}`)
      return {}
    }
  }

  async listVendorAuthOptions(): Promise<Record<string, VendorAuthOption[]>> {
    try {
      const integrations = await this.withClient((client) => client.integrations())
      const out: Record<string, VendorAuthOption[]> = {}
      for (const integration of integrations) {
        const options = vendorAuthMethods(integration).map(authOption)
        if (options.length > 0) out[integration.id] = options
      }
      return out
    } catch (err) {
      logger.warn('OpencodeAuth', `listVendorAuthOptions() failed: ${errText(err)}`)
      return {}
    }
  }

  /**
   * Vend `key` as ClaudeUI's `cred_claudeui_<vendor>_v<n>` and make it active.
   * The same key already vended writes nothing (the shared-provider sync
   * re-vends every key at boot).
   */
  async setVendorApiKey(vendorId: string, key: string): Promise<void> {
    await opencodeCredentialStore.vendKey(vendorId, key)
  }

  /**
   * Which vendors have an active credential, and of what type — the row
   * opencode uses, ClaudeUI's or the user's. Never key material.
   */
  async listVendorCredentialIds(): Promise<Record<string, 'api' | 'oauth'>> {
    return credentialTypes(
      await opencodeCredentialStore.snapshot().catch(() => opencodeCredentialStore.cachedSnapshot())
    )
  }

  async oauthAuthorize(
    vendorId: string,
    method: number,
    inputs?: Record<string, string>
  ): Promise<VendorOAuthAttempt> {
    await this.cancelVendorOauth()
    const conn = await opencodeServerManager.acquire(PERSISTED_SESSIONS_DIR, NO_TURN)
    const client = new OpencodeClient(conn)
    try {
      const integration = (
        await client.call('integration.get', { params: { integrationID: vendorId } })
      ).data
      const chosen = vendorAuthMethods(integration)[method]
      if (!chosen || chosen.type !== 'oauth')
        throw new Error(`opencode offers no OAuth method #${method} for ${vendorId}`)
      // Only a fresh vendor method may write the one-off ownership label.
      const signin = await opencodeCredentialStore.prepareSignin(vendorId)
      const attempt = (
        await client.call('integration.oauth.connect', {
          params: { integrationID: vendorId },
          body: {
            methodID: chosen.id,
            label: signin.label,
            ...(inputs && Object.keys(inputs).length > 0 ? { answer: inputs } : {})
          }
        })
      ).data
      const expires = Number(attempt.time.expires)
      const hold: OauthHold = {
        conn,
        client,
        vendorId,
        attemptID: attempt.attemptID,
        mode: attempt.mode,
        expires: Number.isFinite(expires) ? expires : Date.now() + 10 * 60_000,
        released: false,
        signin
      }
      this.oauthHold = hold
      // A notice can be left open without ever starting callback polling.
      // The attempt expires in opencode; release our process lease too.
      hold.expiryTimer = setTimeout(
        () => this.releaseOauthHold(hold),
        Math.max(0, hold.expires - Date.now())
      )
      hold.expiryTimer.unref()
      return {
        url: attempt.url,
        method: attempt.mode,
        instructions: attempt.instructions,
        ...(attempt.notice?.trim() ? { notice: attempt.notice, expiresAt: hold.expires } : {})
      }
    } catch (err) {
      opencodeServerManager.releaseIfCurrent(PERSISTED_SESSIONS_DIR, conn)
      throw err
    }
  }

  /**
   * Finish the attempt `oauthAuthorize` started: submit the pasted code, or
   * wait for the browser/device flow to complete. The row opencode stores
   * (opencode's id) is recorded as ClaudeUI's: removed with the provider, and
   * the slot given back to the row active before it.
   */
  async oauthCallback(vendorId: string, _method: number, code?: string): Promise<boolean> {
    const hold = this.oauthHold
    if (!hold || hold.vendorId !== vendorId) return false
    try {
      if (Date.now() >= hold.expires) return false
      const params = { integrationID: vendorId, attemptID: hold.attemptID }
      if (code !== undefined && code !== '') {
        await hold.client.call('integration.oauth.complete', { params, body: { code } })
      } else {
        for (;;) {
          if (hold.released) return false
          const status = (await hold.client.call('integration.oauth.status', { params })).data
          if (status.status === 'complete') break
          if (status.status === 'failed') throw new Error(status.message)
          if (status.status === 'expired' || Date.now() > hold.expires) return false
          await sleep(OAUTH_POLL_MS)
        }
      }
      await opencodeCredentialStore
        .adoptSignin(vendorId, hold.signin.label, hold.signin.previousActive)
        .catch((err: unknown) =>
          logger.warn(
            'OpencodeAuth',
            `recording the ${vendorId} sign-in failed: ${logSafeError(err)}`
          )
        )
      this.invalidateCache()
      invalidateOpencodeModelCache()
      await opencodeCredentialStore.snapshot().catch(() => null)
      return true
    } finally {
      this.releaseOauthHold(hold)
    }
  }

  /** Abandon an in-flight OAuth attempt and release the server it lives in. */
  async cancelVendorOauth(): Promise<void> {
    const hold = this.oauthHold
    if (!hold || hold.released) return
    await hold.client
      .call('integration.oauth.cancel', {
        params: { integrationID: hold.vendorId, attemptID: hold.attemptID }
      })
      .catch(() => {})
    this.releaseOauthHold(hold)
  }

  /**
   * An EXPLICIT user Remove of this provider's credentials: deletes EVERY row
   * opencode's credential table holds for it — the user's own keys, sign-ins
   * made in opencode, external references, ClaudeUI's rows. The table is shared
   * with the user's own opencode (ADR-097 §6), which loses them too, so only an
   * explicit, confirmed user action may come here: the provider-management
   * Remove and the `vendor-auth:remove` channel. Pi's `removeVendorAuth` means
   * the same on its side (the entry goes whoever wrote it). A shared-provider
   * route's removal is `removeVendorKey` and stays ClaudeUI's-rows-only.
   * Rejects while opencode is not installed (nothing is queued), and while an
   * enabled shared route claims the provider (through the store's
   * `claimedBySharedRoute` guard, wired in `startCoreServices`).
   */
  async removeVendorAuth(vendorId: string): Promise<void> {
    // A removal always leaves a trace: the vendor and the call site, never the key.
    await opencodeCredentialStore.removeIntegration(
      vendorId,
      `remove ${vendorId} (${removalCaller()})`
    )
  }

  /**
   * Remove ClaudeUI's API key only (a shared provider's route) — a sign-in the
   * user started from ClaudeUI's provider screen is not that route's to take,
   * and a row of the user's own never is.
   */
  async removeVendorKey(vendorId: string): Promise<void> {
    await opencodeCredentialStore.removeSlot(
      vendorId,
      'key',
      `remove ${vendorId} key (${removalCaller()})`
    )
  }

  // ── CredentialSync's ChatGPT target (structural `OpencodeChatgptTarget`) ─────

  /** Vend the active ChatGPT account: access-only, padded expiry, rotate-by-replace (§5). */
  async vendChatgpt(
    cred: ChatgptCredentialInput,
    isClaudeuiToken?: ClaudeuiTokenCheck
  ): Promise<void> {
    await opencodeCredentialStore.vendChatgpt(
      { access: cred.access, expires: cred.expires, accountId: cred.accountId },
      isClaudeuiToken
    )
  }

  /** Remove ClaudeUI's ChatGPT rows and give the `openai` slot back (§5). */
  async removeChatgpt(
    context: string,
    isClaudeuiToken?: ClaudeuiTokenCheck,
    options: { vaultEmptying?: boolean } = {}
  ): Promise<boolean> {
    // The vault being emptied is an explicit disconnect: look even without
    // ClaudeUI's record (it may have been lost), and let ClaudeUI's row go even
    // if opencode then falls back to a copy. Every other removal keeps it then.
    return opencodeCredentialStore.removeSlot(
      CHATGPT_INTEGRATION_ID,
      'oauth',
      context,
      isClaudeuiToken,
      { force: options.vaultEmptying === true, vaultEmptying: options.vaultEmptying === true }
    )
  }

  /** What this process last vended (real expiry) — the pre-turn gate's input. */
  vendedChatgpt(): VendedChatgpt | null {
    return opencodeCredentialStore.vendedChatgpt()
  }

  // ── Session helpers ───────────────────────────────────────────────────────────

  /** Never charge a past step to a different row that has since become active. */
  matchesActiveCredential(vendorId: string, credentialID: string): boolean {
    return (
      opencodeCredentialStore.cachedSnapshot()?.integrations.get(vendorId)?.activeCredentialID ===
      credentialID
    )
  }

  /** A turn's own credential source takes precedence over the global probe. */
  buildAccountRef(
    vendorId: string,
    bypassVendor = this.identityProviders.has(vendorId)
  ): AccountRef | null {
    if (bypassVendor)
      return {
        engineId: 'opencode',
        vendorId,
        billingType: FREE_OPENCODE_VENDOR_IDS.has(vendorId) ? 'free' : 'unknown',
        authState: 'unknown'
      }
    if (this.identityProviders.has(vendorId)) {
      // A project may also override a global identity with a vendor credential.
      const type = opencodeCredentialStore.cachedSnapshot()?.integrations.get(vendorId)?.activeType
      if (!type) return null
      return {
        engineId: 'opencode',
        vendorId,
        authState: 'authenticated',
        billingType: type === 'oauth' ? 'subscription' : type === 'api' ? 'apiKey' : 'unknown'
      }
    }
    const entry = this.cachedVendorMap?.[vendorId]
    if (!entry) return null
    return {
      engineId: 'opencode',
      vendorId,
      billingType: entry.billingType,
      authState: entry.authState,
      label: entry.label
    }
  }

  /**
   * Which ACCOUNT this vendor's turns run under (ADR-071 §3): the identity of
   * the integration's active row as last read (identities only are cached),
   * else `opencode:<vendor>:native`. Synchronous: usage rows are written from
   * synchronous paths.
   */
  accountIdentity(
    vendorId: string,
    bypassVendor = this.identityProviders.has(vendorId)
  ): AccountIdentity {
    if (!bypassVendor) {
      const identity = opencodeCredentialStore
        .cachedSnapshot()
        ?.integrations.get(vendorId)?.identity
      if (identity) return identity
    }
    return { accountKey: nativeAccountKey('opencode', vendorId), accountLabel: vendorId }
  }

  /** Warm the probe cache (session start). */
  async warmCache(): Promise<void> {
    if (!this.cachedVendorMap) this.cachedVendorMap = await this.fetchVendorMap()
  }

  // ── Private ─────────────────────────────────────────────────────────────────

  private invalidateCache(): void {
    this.cachedVendorMap = null
    this.identityProviders.clear()
  }

  private async withClient<T>(read: (client: OpencodeClient) => Promise<T>): Promise<T> {
    const conn = await opencodeServerManager.acquire(PERSISTED_SESSIONS_DIR, NO_TURN)
    try {
      return await read(new OpencodeClient(conn))
    } finally {
      opencodeServerManager.releaseIfCurrent(PERSISTED_SESSIONS_DIR, conn)
    }
  }

  private releaseOauthHold(hold: OauthHold): void {
    if (!hold.released) {
      hold.released = true
      clearTimeout(hold.expiryTimer)
      opencodeServerManager.releaseIfCurrent(PERSISTED_SESSIONS_DIR, hold.conn)
    }
    if (this.oauthHold === hold) this.oauthHold = null
  }
}

/** Singleton opencode auth provider. */
export const opencodeAuthProvider = new OpencodeAuthProvider()
