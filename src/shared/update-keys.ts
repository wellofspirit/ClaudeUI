/**
 * The public keys an update manifest signature must verify under (Ed25519,
 * base64 DER SPKI), pinned in the build. A list so a key can be rotated: add the
 * new key and ship a release, then sign with it, later drop the old one.
 *
 * The private half is the `release` environment's `UPDATE_SIGNING_KEY` secret;
 * the runbook is in `docs/architecture/app-updates.md`. With no key here no
 * signature verifies. `id` is a label: the first 16 hex chars of the SPKI's sha256.
 */
export const UPDATE_PUBLIC_KEYS: readonly { id: string; spki: string }[] = [
  { id: 'c21941023361cc19', spki: 'MCowBQYDK2VwAyEALJHK/xnkrvvv9ltpeLPy02UrqfLV5Axl7yKPDC69rm4=' }
]

/**
 * macOS: designated requirements a staged release may satisfy instead of the
 * running app's own (design review ruling 10). A release is accepted when
 * `codesign --verify -R '=<requirement>'` passes for the running app's
 * designated requirement OR for one of these, so a change of signing
 * certificate can be shipped: add the new certificate's requirement here in a
 * release signed with the old one, then sign with the new one. Empty by default:
 * only the running app's own identity is accepted. Ignored when the running app
 * is ad-hoc signed (a local build), which has no identity to keep.
 */
export const UPDATE_ACCEPTED_REQUIREMENTS: readonly string[] = []
