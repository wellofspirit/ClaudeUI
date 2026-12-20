import type { OpencodeClient } from './OpencodeClient'
import type {
  Integration_Info,
  Integration_KeyMethod,
  Integration_OAuthMethod,
  Provider_Info
} from './protocol-v2/openapi'

// opencode 2.6: the method is advertised on a provider, but connects (and
// replaces) ONE identity:<id> row shared with other providers and MCP servers.
export const isSharedIdentity = (id: string): boolean => id.startsWith('identity:')

export type VendorMethod = Integration_KeyMethod | Integration_OAuthMethod

/** The index sent to authorize is in this filtered list, in native order. */
export function vendorAuthMethods(integration: Integration_Info): VendorMethod[] {
  if (isSharedIdentity(integration.id)) return []
  return integration.methods.filter(
    (method): method is VendorMethod =>
      method.type === 'key' || (method.type === 'oauth' && !isSharedIdentity(method.id))
  )
}

/** Command identities may have no integration or sign-in method at all. */
export function identityOnly(integration?: Integration_Info, provider?: Provider_Info): boolean {
  if (isSharedIdentity(integration?.id ?? provider?.id ?? '')) return true
  const identity =
    provider?.experimental?.identity !== undefined ||
    integration?.methods.some((method) => method.type === 'oauth' && isSharedIdentity(method.id)) ||
    integration?.connections.some(
      (connection) =>
        connection.type === 'credential' && connection.experimental?.identity !== undefined
    )
  return !!identity && (!integration || vendorAuthMethods(integration).length === 0)
}

export type ProviderAuthSource = 'identity' | 'vendor' | 'unknown'

/**
 * Match ModelResolver.prepare: an explicit identity replaces the vendor
 * credential, even if the latter still exists. Resolve on the turn's own
 * server and directory, never against the Settings catalog. A failed read
 * is not proof that a personal credential was rejected.
 */
export async function providerAuthSource(
  client: Pick<OpencodeClient, 'call'>,
  directory: string,
  providerID: string
): Promise<ProviderAuthSource> {
  try {
    const { data } = await client.call('provider.get', {
      directory,
      params: { providerID },
      timeoutMs: 3000
    })
    return data.experimental?.identity !== undefined ? 'identity' : 'vendor'
  } catch {
    return 'unknown'
  }
}
