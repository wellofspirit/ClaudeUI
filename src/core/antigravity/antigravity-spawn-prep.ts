import type { EngineSpawnPrep } from '../providers/SpawnPrepRegistry'
import { resolveAgySpawnModel } from './model-discovery'

/**
 * Antigravity needs no launch-env preparation. The model is checked against the catalog (ADR-059,
 * `resolveAgySpawnModel`): a model the account's catalog lacks is refused, the built-in default
 * falls back to agy's own, and with no catalog yet agy is the judge. It never spawns a probe: the
 * session's own `session/new` answer refreshes the catalog.
 */
export const antigravitySpawnPrep: EngineSpawnPrep = async (model) => ({
  resolvedModel: await resolveAgySpawnModel(model)
})
