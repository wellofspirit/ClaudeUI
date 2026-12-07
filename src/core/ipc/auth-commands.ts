/**
 * The vendor-credential / account / native-OAuth command surface — ONE
 * declaration, both transports (ADR-057, the S4 vendor-OAuth series).
 *
 * These verbs used to be inline `handleIpc({...})` registrations in
 * `session.ipc.ts` with no remote twin — desktop-only by omission. The headless
 * admission ruling (2026-08-17) makes everything except host-PHYSICAL verbs
 * changeable from the remote UI, and ADR-056 reclassified this whole family from
 * `admin` to `config` (it is engine/vendor configuration — which model account
 * the host bills — not the session-security area `admin` now names exactly). So
 * they moved here, as transport-agnostic registrations in the
 * `stream-watch.ts` / `config-commands.ts` shape: `session.ipc.ts` spreads them
 * with `handleIpc`, `remote-handlers.ts` with `handleRemote`, both spreading the
 * SAME declaration. The registry's declaration-conflict throw is what makes the
 * two surfaces unable to disagree.
 *
 * **Flows, not just data.** Three of these verbs open an OAuth flow, and a
 * remote caller must not trigger a host-physical browser open:
 *
 *  - `auth:sign-in` / `account:add` (native Claude OAuth, cli.js-owned): the
 *    handler reads `connection.identity.method` — the `host` connection opens
 *    the host browser (byte-identical to before), a remote connection skips
 *    `shell.openExternal` and gets `manualUrl` back on the state instead
 *    (threaded through `signIn({ remote })`). The token EXCHANGE stays host-side
 *    either way. This is the "origin-derived flag" of the ADR-057 §sign-in
 *    ruling — ONE shared body whose behaviour derives from WHO called, never a
 *    second handler.
 *  - `vendor-auth:oauth-authorize`: for opencode's `auto` method the loopback
 *    lives inside the host's opencode server, unreachable from a remote browser,
 *    so a remote caller is refused with an actionable message (use the `code`
 *    method, or the desktop). pi's ChatGPT `auto` is NOT refused — it completes
 *    remotely via the paste-back path (`vendor-auth:oauth-callback` carries the
 *    pasted URL as its `code` arg; see `chatgpt-oauth.ts`).
 *
 * **Token material NEVER crosses the wire.** `probe` / `list-keys` return
 * booleans / credential-kind / labels only; the mutations return void/void-ish.
 * No handler here returns `access` / `refresh` / a key.
 *
 * `requireEngineAuth` and `setAccountEnabled` are INJECTED (the desktop auth
 * subsystem — `engineAuthRegistry`, `account-manager` — stays in `src/main`
 * because it opens the OAuth browser). `session.ipc.ts` passes the real
 * singletons; `remote-handlers.ts` receives them from `boot-core`. The shape
 * mirrors `config-commands.ts` taking the `SessionManager` explicitly.
 *
 * NOT here: `account:get` (a query already registered on both transports) and
 * `shared-provider:list` / `statuses` / `models` (queries, already on both) —
 * those never moved. Only the MUTATIONS the S1b sweep deferred land here.
 *
 * Since ADR-065 phase 6 one READ lands here too: `provider-registry:list`. It is
 * new rather than moved, and it is declared in this module for the reason the
 * module exists — ONE declaration both registrars spread, so the unified
 * provider list cannot end up desktop-only by omission the way this family did.
 */

import { safeHandler } from './safe-handler'
import { opt } from './wire-args'
import { CHATGPT_PROVIDER_ID } from '../auth/vault/AuthVault'
import { credentialSync } from '../auth/vault/CredentialSync'
import type { CommandConnection, CommandRegistration } from './command-registry'
import type { EngineAuthProvider } from '../auth/EngineAuthProvider'
import { sharedProviderService } from '../shared-providers'
import { listProviderRegistry } from '../shared-providers/provider-registry'
import type {
  AccountsState,
  AuthFlowState,
  EngineId,
  VendorAuthMap,
  VendorAuthOption,
  VendorDeviceCodeStart,
  VendorDeviceCodeStatus
} from '../../shared/types'
import {
  validateVendorId,
  type ConfigurableHarnessId,
  type EndpointProbeInput,
  type EndpointProbeResult,
  type SharedProviderAccountList,
  type SharedProviderCuration,
  type SharedProviderDefinition,
  type SharedProviderProtocol
} from '../../shared/shared-provider'
import type { ProviderRegistrySnapshot } from '../../shared/provider-registry'

/** The protocols `shared-provider:probe` accepts — the definition's own enum. */
const PROBE_PROTOCOLS: ReadonlySet<SharedProviderProtocol> = new Set([
  'openai-completions',
  'openai-responses',
  'anthropic-messages'
])

/**
 * The desktop-auth capabilities this family needs, injected from the boot seam
 * so the (Electron-free) core registrar never imports the `src/main` singletons.
 */
export interface AuthCommandDeps {
  /** `engineAuthRegistry.require(engineId)` — throws if the engine has no provider. */
  requireEngineAuth(engineId: EngineId): EngineAuthProvider
  /** `accountManager.setEnabled(enabled)` — toggles multi-account (file-credential) mode. */
  setAccountEnabled(enabled: boolean): Promise<AccountsState> | AccountsState
}

/** True for any caller other than the host's own in-process surface. */
function isRemote(connection: CommandConnection): boolean {
  return connection.identity.method !== 'host'
}

/**
 * The definition behind a `provider-account:*` call, or a refusal.
 *
 * Accounts are a SUBSCRIPTION concept (ADR-068 §2) and the account store is the
 * ChatGPT vault's — a custom provider holds one API key and has nothing to
 * switch between. Answering an empty list for those would make a broken call
 * look like a provider with no accounts yet, so it is an error instead.
 */
function accountProvider(providerId: string): SharedProviderDefinition {
  const definition = sharedProviderService
    .listDefinitions()
    .find((candidate) => candidate.id === providerId)
  if (!definition) throw new Error(`Unknown shared provider: ${providerId}`)
  if (definition.kind !== 'subscription' || definition.id !== CHATGPT_PROVIDER_ID) {
    throw new Error(`Shared provider "${providerId}" does not have accounts`)
  }
  return definition
}

/**
 * The harnesses a `replaceOwn` argument names (S7f): absent is none. Anything
 * but a list of harness ids is refused — never read as "every harness", which
 * is how a question asked about one harness could replace another's own key.
 */
function confirmedHarnesses(value: unknown): ConfigurableHarnessId[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some((harness) => harness !== 'pi' && harness !== 'opencode'))
    throw new Error('Invalid replaceOwn: expected a list of harnesses')
  return value as ConfigurableHarnessId[]
}

/**
 * Every channel in this family, transport-agnostic. Takes its desktop-auth
 * dependencies explicitly (see the module header) rather than closing over
 * module state.
 */
export function authCommands(deps: AuthCommandDeps): Array<Omit<CommandRegistration, 'transport'>> {
  const claude = (): EngineAuthProvider => deps.requireEngineAuth('claude')

  return [
    // -----------------------------------------------------------------------
    // Native Anthropic OAuth (ADR-014) — cli.js owns the flow; we drive it.
    // `auth:sign-in` is remote-aware (openExternal skip + manualUrl surfacing).
    // -----------------------------------------------------------------------
    {
      channel: 'auth:sign-in',
      capability: 'config',
      kind: 'command',
      withConnection: true,
      handler: async (connection: CommandConnection): Promise<AuthFlowState | undefined> =>
        claude().signIn?.({ remote: isRemote(connection) })
    },
    {
      channel: 'auth:submit-code',
      capability: 'config',
      kind: 'command',
      handler: async (code: string): Promise<AuthFlowState | undefined> =>
        claude().submitCode?.(code)
    },
    {
      channel: 'auth:cancel',
      capability: 'config',
      kind: 'command',
      handler: async (): Promise<void> => claude().cancelSignIn?.()
    },

    // -----------------------------------------------------------------------
    // Engine-routed driven sign-in (S7): the provider's own `signIn` /
    // `submitCode` / `signInStatus` / `cancelSignIn`, for an engine whose
    // sign-in is not a vendor credential (Antigravity: agy's `agy acp --login`
    // in the background, the pasted code relayed to its stdin once). `config`
    // like the rest of this family, served on both transports like ChatGPT's
    // paste-back: the host never opens a browser for these (the CLIENT opens
    // `manualUrl`), so a remote caller is no different. The code is an
    // argument, never logged: the audit row records the channel only, and no
    // error a provider throws here quotes it.
    // -----------------------------------------------------------------------
    {
      channel: 'engine-auth:sign-in',
      capability: 'config',
      kind: 'command',
      withConnection: true,
      handler: safeHandler(
        async (connection: CommandConnection, engineId: EngineId): Promise<AuthFlowState> => {
          const provider = deps.requireEngineAuth(engineId)
          if (!provider.signIn) throw new Error(`Engine "${engineId}" does not support signIn`)
          return provider.signIn({ remote: isRemote(connection) })
        }
      )
    },
    {
      channel: 'engine-auth:submit-code',
      capability: 'config',
      kind: 'command',
      // `flowId` names the flow the code answers (`AuthFlowState.flowId`); the provider refuses
      // a code for any other flow, so a stale paste or another client's flow is never answered.
      handler: safeHandler(
        async (
          engineId: EngineId,
          code: string,
          flowId?: string | null
        ): Promise<AuthFlowState> => {
          const provider = deps.requireEngineAuth(engineId)
          if (!provider.submitCode) {
            throw new Error(`Engine "${engineId}" does not support submitCode`)
          }
          return provider.submitCode(code, opt(flowId))
        }
      )
    },
    {
      // Polled while `submit-code` answered `authorizing` (agy still finishing;
      // the web transport refuses an invoke past thirty seconds).
      channel: 'engine-auth:sign-in-status',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(
        async (engineId: EngineId, flowId?: string | null): Promise<AuthFlowState> => {
          const provider = deps.requireEngineAuth(engineId)
          if (!provider.signInStatus) {
            throw new Error(`Engine "${engineId}" does not support signInStatus`)
          }
          return provider.signInStatus(opt(flowId))
        }
      )
    },
    {
      channel: 'engine-auth:cancel',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (engineId: EngineId, flowId?: string | null): Promise<void> => {
        // No-op for an engine with no driven sign-in, like `vendor-auth:oauth-cancel`. Ends only
        // the flow named: another client's flow is never ended by this one's close.
        await deps.requireEngineAuth(engineId).cancelSignIn?.(opt(flowId))
      })
    },

    // -----------------------------------------------------------------------
    // Multi-account (ADR-015). `account:get` (query) stays in the transport
    // registrars; the MUTATIONS land here. `account:add` is remote-aware for
    // the same reason `auth:sign-in` is (it kicks off a login).
    // -----------------------------------------------------------------------
    {
      channel: 'account:set-enabled',
      capability: 'config',
      kind: 'command',
      handler: async (enabled: boolean): Promise<AccountsState> => deps.setAccountEnabled(enabled)
    },
    {
      channel: 'account:add',
      capability: 'config',
      kind: 'command',
      withConnection: true,
      handler: async (connection: CommandConnection): Promise<AccountsState | undefined> =>
        claude().addAccount?.({ remote: isRemote(connection) })
    },
    {
      channel: 'account:switch',
      capability: 'config',
      kind: 'command',
      handler: async (id: string): Promise<AccountsState | undefined> =>
        claude().switchAccount?.(id)
    },
    {
      channel: 'account:delete',
      capability: 'config',
      kind: 'command',
      handler: async (id: string): Promise<AccountsState | undefined> =>
        claude().deleteAccount?.(id)
    },

    // -----------------------------------------------------------------------
    // Engine-routed per-vendor auth (opencode / pi multi-vendor). Each guards
    // the optional provider method and throws a clear error when absent —
    // identical bodies to the pre-S4 inline handlers in session.ipc.ts.
    // -----------------------------------------------------------------------
    {
      channel: 'vendor-auth:probe',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(async (engineId: EngineId): Promise<VendorAuthMap> => {
        return deps.requireEngineAuth(engineId).probe()
      })
    },
    {
      channel: 'vendor-auth:list-options',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(
        async (engineId: EngineId): Promise<Record<string, VendorAuthOption[]>> => {
          const provider = deps.requireEngineAuth(engineId)
          if (!provider.listVendorAuthOptions) {
            throw new Error(`Engine "${engineId}" does not support listVendorAuthOptions`)
          }
          return provider.listVendorAuthOptions()
        }
      )
    },
    {
      channel: 'vendor-auth:list-keys',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(async (engineId: EngineId): Promise<Record<string, 'api' | 'oauth'>> => {
        const provider = deps.requireEngineAuth(engineId)
        if (!provider.listVendorCredentialIds) {
          throw new Error(`Engine "${engineId}" does not support listVendorCredentialIds`)
        }
        return provider.listVendorCredentialIds()
      })
    },
    {
      channel: 'vendor-auth:set-key',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(
        async (engineId: EngineId, vendorId: string, key: string): Promise<void> => {
          const provider = deps.requireEngineAuth(engineId)
          if (!provider.setVendorApiKey) {
            throw new Error(`Engine "${engineId}" does not support setVendorApiKey`)
          }
          return provider.setVendorApiKey(vendorId, key)
        }
      )
    },
    {
      channel: 'vendor-auth:oauth-authorize',
      capability: 'config',
      kind: 'command',
      withConnection: true,
      handler: safeHandler(
        async (
          connection: CommandConnection,
          engineId: EngineId,
          vendorId: string,
          method: number,
          inputs?: Record<string, string>
        ): Promise<{ url: string; method: 'auto' | 'code'; instructions: string }> => {
          const provider = deps.requireEngineAuth(engineId)
          if (!provider.oauthAuthorize) {
            throw new Error(`Engine "${engineId}" does not support oauthAuthorize`)
          }
          const result = await provider.oauthAuthorize(vendorId, method, inputs)
          // opencode's `auto` method drives a loopback INSIDE the host's opencode
          // server process — a remote browser can never reach it (ADR-057). Tear
          // the just-started flow down and refuse with an actionable message.
          // pi's ChatGPT `auto` is deliberately NOT refused: it completes remotely
          // via the paste-back path on `vendor-auth:oauth-callback`.
          if (isRemote(connection) && engineId === 'opencode' && result.method === 'auto') {
            await provider.cancelVendorOauth?.()
            throw new Error(
              "opencode's automatic browser sign-in only completes on the host machine. " +
                "Choose the 'paste a code' method, or sign in from the desktop app."
            )
          }
          return result
        }
      )
    },
    {
      channel: 'vendor-auth:device-code-start',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(
        async (engineId: EngineId, vendorId: string): Promise<VendorDeviceCodeStart> => {
          const provider = deps.requireEngineAuth(engineId)
          if (!provider.deviceCodeStart) {
            throw new Error(`Engine "${engineId}" does not support deviceCodeStart`)
          }
          const started = await provider.deviceCodeStart(vendorId)
          // Rebuilt field-by-field, not spread: the flow object could grow a
          // field (device_auth_id is the one that must never leave the host) and
          // a spread would ship it the day it appears (ADR-068 §3 / Slice 7).
          return {
            verificationUrl: started.verificationUrl,
            userCode: started.userCode,
            expiresAt: started.expiresAt
          }
        }
      )
    },
    {
      // The WAIT the start above kicked off. A `query`, polled every few seconds
      // — not one long invoke: the web transport rejects any invoke that outlives
      // thirty seconds (`web/connection.ts`, `INVOKE_TIMEOUT_MS`) and a device
      // code lives for fifteen minutes. It also means a dropped socket costs the
      // client nothing: the host holds the outcome.
      channel: 'vendor-auth:device-code-status',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(async (engineId: EngineId): Promise<VendorDeviceCodeStatus> => {
        const provider = deps.requireEngineAuth(engineId)
        if (!provider.deviceCodeStatus) {
          throw new Error(`Engine "${engineId}" does not support deviceCodeStart`)
        }
        const status = await provider.deviceCodeStatus()
        // Rebuilt, like the start result: only the state and, on a failure, the
        // host's own message ever reach the client.
        return status.state === 'error' && status.error
          ? { state: 'error', error: status.error }
          : { state: status.state }
      })
    },
    {
      channel: 'vendor-auth:oauth-callback',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(
        async (
          engineId: EngineId,
          vendorId: string,
          method: number,
          code?: string | null
        ): Promise<boolean> => {
          const provider = deps.requireEngineAuth(engineId)
          if (!provider.oauthCallback) {
            throw new Error(`Engine "${engineId}" does not support oauthCallback`)
          }
          // `code` may be a bare code OR a whole pasted callback URL — the
          // provider (pi ChatGPT / opencode) decides how to consume it (ADR-057).
          //
          // Through `opt` because the CODELESS call is a real one: the `auto`
          // method awaits the host-side loopback with no code at all, and over
          // the web transport that omission arrives as an explicit `null`.
          // `OpencodeAuthProvider` hands the value to `OpencodeClient.oauthCallback`,
          // which spreads it into the POST body on `code !== undefined` — so a
          // `null` would be sent as `"code": null` to an endpoint that types the
          // field `Schema.optional(Schema.String)` and rejects null outright.
          return provider.oauthCallback(vendorId, method, opt(code))
        }
      )
    },
    {
      channel: 'vendor-auth:oauth-cancel',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (engineId: EngineId): Promise<void> => {
        // No-op if the engine doesn't drive OAuth flows.
        await deps.requireEngineAuth(engineId).cancelVendorOauth?.()
      })
    },
    {
      channel: 'vendor-auth:remove',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (engineId: EngineId, vendorId: string): Promise<void> => {
        const provider = deps.requireEngineAuth(engineId)
        if (!provider.removeVendorAuth) {
          throw new Error(`Engine "${engineId}" does not support removeVendorAuth`)
        }
        // The WIDE verb on every engine (opencode: every credential row of the
        // provider, the user's own included): only an explicit, confirmed user
        // action may call this channel (ADR-097 §5 amendment 2026-10-21).
        return provider.removeVendorAuth(vendorId)
      })
    },

    // -----------------------------------------------------------------------
    // Shared-provider MUTATIONS (the reads — list/statuses/models — stay in the
    // transport registrars). `sharedProviderService` is a core singleton, so no
    // injection needed. `set-key` stores an API key host-side; it never returns
    // one. ADR-056 reclassified this family admin→config with the rest.
    // -----------------------------------------------------------------------
    // The unified provider READ MODEL (ADR-065 § "Providers: one list"). A
    // `query`, `config` like the rest of this family: it composes the shared
    // definitions, opencode's catalog and pi's vendor entries into one list and
    // carries no key material — every count, chip and badge is derived, and the
    // mutations behind the row are the existing channels above and below.
    {
      // S7f round 3 — who holds a key of their OWN for a provider right now,
      // read from the harnesses' auth files (never a cached catalog), so an
      // own-key question names exactly them. Harness ids only; no key leaves.
      channel: 'shared-provider:own-key-holders',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(async (id: unknown): Promise<ConfigurableHarnessId[]> => {
        validateVendorId(id)
        return sharedProviderService.ownKeyHolders(id)
      })
    },
    {
      channel: 'provider-registry:list',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(async (): Promise<ProviderRegistrySnapshot> => listProviderRegistry())
    },
    // -----------------------------------------------------------------------
    // Subscription ACCOUNTS (ADR-068 §2). The vault holds N ChatGPT accounts and
    // vends the ACTIVE one to pi and opencode; these four are how the UI reads
    // and moves that. ADDING an account is deliberately not here — it is the
    // existing PKCE sign-in (`vendor-auth:oauth-authorize` / `-callback` on pi's
    // `openai-codex` vendor), whose completion now upserts.
    //
    // Token-free like the rest of this family: `list` returns ids, emails, plan
    // names and expiries; the three mutations return nothing at all.
    // -----------------------------------------------------------------------
    {
      channel: 'provider-account:list',
      capability: 'config',
      kind: 'query',
      handler: safeHandler(async (providerId: string): Promise<SharedProviderAccountList> => {
        accountProvider(providerId)
        const status = await credentialSync.getStatus()
        return {
          activeId: status.activeId,
          // Field-picked rather than passed through: the status is the vault's
          // shape, and only these fields are ever allowed across a wire.
          accounts: status.accounts.map(
            ({ id, email, accountId, planType, expiresAt, needsReauth }) => ({
              id,
              ...(email ? { email } : {}),
              ...(accountId ? { accountId } : {}),
              ...(planType ? { planType } : {}),
              expiresAt,
              needsReauth
            })
          )
        }
      })
    },
    {
      channel: 'provider-account:switch',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (providerId: string, id: string): Promise<void> => {
        accountProvider(providerId)
        await credentialSync.switchActiveAccount(id)
      })
    },
    {
      channel: 'provider-account:remove',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (providerId: string, id: string): Promise<void> => {
        accountProvider(providerId)
        await credentialSync.removeAccount(id)
      })
    },
    {
      channel: 'shared-provider:save',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (definition: SharedProviderDefinition) =>
        sharedProviderService.saveDefinition(definition)
      )
    },
    {
      // Detect for a custom endpoint: the host reads the server's `/models`
      // (and SGLang's `/model_info`). `config` like the save beside it, because
      // it makes the host fetch a URL the caller typed — a view-only remote
      // session must not get the host as a proxy into its network. The key is
      // typed, or read from the vault host-side by `providerId`; the answer
      // carries model facts only.
      channel: 'shared-provider:probe',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (input: unknown): Promise<EndpointProbeResult> => {
        // A wire payload: every field is checked before the host dials anything.
        const { baseUrl, protocol, apiKey, providerId } = (input ?? {}) as Record<string, unknown>
        if (
          typeof baseUrl !== 'string' ||
          (apiKey != null && typeof apiKey !== 'string') ||
          (providerId != null && typeof providerId !== 'string')
        )
          throw new Error('Invalid endpoint probe request')
        if (protocol != null && !PROBE_PROTOCOLS.has(protocol as SharedProviderProtocol))
          throw new Error(`Unknown protocol: ${String(protocol)}`)
        const request: EndpointProbeInput = {
          baseUrl,
          ...(protocol != null ? { protocol: protocol as SharedProviderProtocol } : {}),
          ...(apiKey ? { apiKey: apiKey as string } : {}),
          ...(providerId ? { providerId: providerId as string } : {})
        }
        return sharedProviderService.probeEndpoint(request)
      })
    },
    {
      channel: 'shared-provider:remove',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (id: string) => sharedProviderService.removeDefinition(id))
    },
    {
      channel: 'shared-provider:set-route',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (id: string, harness: ConfigurableHarnessId, enabled: boolean) =>
        sharedProviderService.setRouteEnabled(id, harness, enabled)
      )
    },
    {
      // `replaceOwn` names the harnesses whose own key for the vendor the user
      // agreed to replace (ADR-082 §8, S7f); every other harness keeps its own.
      // The keys are compared host-side.
      channel: 'shared-provider:set-key',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (id: string, key: string, replaceOwn?: unknown) =>
        sharedProviderService.setApiKey(id, key, confirmedHarnesses(replaceOwn))
      )
    },
    {
      // ADR-074 §6: turn a key an engine already holds into a catalog definition.
      // `keep` names the engine whose key wins (a conflict, or a key only one
      // engine holds); omitted, both engines must hold the same key. The key is
      // read and moved host-side — nothing about it comes back.
      channel: 'shared-provider:adopt-native',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (id: string, keep?: ConfigurableHarnessId | null) => {
        if (keep != null && keep !== 'pi' && keep !== 'opencode')
          throw new Error(`Unknown engine: ${String(keep)}`)
        await sharedProviderService.adoptNativeKey(id, opt(keep))
      })
    },
    {
      // ADR-074 §3 — one model list per provider, projected into each enabled
      // engine's allowlist while linked. Shape-checked by the repository on save.
      channel: 'shared-provider:set-curation',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (id: string, curation: SharedProviderCuration) =>
        sharedProviderService.setCuration(id, curation)
      )
    },
    {
      // ADR-074 slice 10 — a key or endpoint provider switched off (delivered to
      // no engine, everything else kept) or back on. `replaceOwn` names the
      // harnesses where the user confirmed switching on may replace a key the
      // harness holds of its own (S7f); the keys are compared host-side.
      channel: 'shared-provider:set-disabled',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (id: string, disabled: boolean, replaceOwn?: unknown) => {
        if (typeof disabled !== 'boolean') throw new Error('Invalid on/off state')
        await sharedProviderService.setDisabled(id, disabled, confirmedHarnesses(replaceOwn))
      })
    },
    {
      // ADR-082 §8 (S7d) — a route whose engine kept a key of its own (an
      // automatic delivery never replaces one) takes the stored key instead,
      // after the same confirm as switching on. The keys stay host-side.
      channel: 'shared-provider:use-stored-key',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (id: string, harness: ConfigurableHarnessId) => {
        if (harness !== 'pi' && harness !== 'opencode')
          throw new Error(`Unknown engine: ${String(harness)}`)
        await sharedProviderService.useStoredKey(id, harness)
      })
    },
    {
      channel: 'shared-provider:sync',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (id: string) => sharedProviderService.syncProvider(id))
    },
    {
      channel: 'shared-provider:disconnect',
      capability: 'config',
      kind: 'command',
      handler: safeHandler(async (id: string) => sharedProviderService.disconnectProvider(id))
    },
    {
      channel: 'shared-provider:set-default',
      capability: 'config',
      kind: 'command',
      // `modelId` omitted is how the UI CLEARS the route's default (the picker
      // sends `value || undefined`), and through `opt` because on the web
      // transport that omission is an explicit `null` by the time it lands here.
      // `setRouteDefaultModel` writes the value straight into the definition —
      // `withRoute(previous, route, { defaultModel: modelId })` — and a `null`
      // KEEPS the key where `undefined` would drop it. That is not a cosmetic
      // difference: `SharedProviderRepository.save` validates before writing and
      // `isRoute` accepts `defaultModel === undefined` or a non-empty string and
      // nothing else, so the clear threw "Invalid shared provider routes" and
      // left the old default in place.
      handler: safeHandler(
        async (id: string, harness: ConfigurableHarnessId, modelId?: string | null) =>
          sharedProviderService.setRouteDefaultModel(id, harness, opt(modelId))
      )
    }
  ]
}
