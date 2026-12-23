// dsh-skill-dock — visibility gate over the live skills registry.
//
// Adapted from wyf0931/dsh-skill-gate (MIT). The only policy change from the
// upstream fork is the default: a scoped view only sees the skills explicitly
// enabled for that session, so a fresh session sees an empty catalog. Unscoped
// views (internal discovery, shared UI catalogs) pass through unchanged.

/** Marker left on the registry so a re-apply (HMR) stays idempotent. */
export const WRAP_KEY = Symbol('skill-dock.originals');

/**
 * Remove exactly the wrappers owned by one handle, restoring the prototype or
 * the previous instance methods. A later wrapper installed by another plugin
 * is left untouched.
 * @param {object} registry - the patched skills service instance.
 * @param {{ originals: object, wrappers: object }} handle - generation to remove.
 */
export function restoreWrapped(registry, handle) {
  for (const key of ['list', 'snapshot', 'get']) {
    if (registry[key] !== handle.wrappers[key]) continue;
    if (typeof handle.originals[key] === 'function') registry[key] = handle.originals[key];
    else delete registry[key];
  }
  if (registry[WRAP_KEY] === handle) delete registry[WRAP_KEY];
}

/**
 * Wrap the three read methods of the live skills registry with per-scope
 * filtering. The gate resolver returns a Set (filter to those names) or null
 * (unscoped view, no filtering).
 * @param {object} registry - live `skills` service instance.
 * @param {(scope: unknown) => Set<string> | null} gateSetForScope - enabled-set resolver for a view scope.
 * @param {{ warn?: (message: string) => void, info?: (message: string) => void }} logger - diagnostics.
 * @returns {{ originals: object, wrappers: object, restore: () => void } | undefined}
 */
export function wrapRegistry(registry, gateSetForScope, logger) {
  if (typeof registry?.list !== 'function' || typeof registry?.snapshot !== 'function' || typeof registry?.get !== 'function') {
    logger?.warn?.('skill-dock: the mounted skills service lacks list/snapshot/get; visibility control stays inactive');
    return undefined;
  }
  const previous = registry[WRAP_KEY];
  if (previous !== undefined) restoreWrapped(registry, previous);
  const originals = { list: registry.list, snapshot: registry.snapshot, get: registry.get };
  const wrappers = {
    async list(options = {}) {
      const skills = await originals.list.call(this, options);
      const gate = gateSetForScope(options?.scope);
      if (gate === null || Array.isArray(skills) !== true) return skills;
      return skills.filter((skill) => gate.has(skill?.name));
    },
    async snapshot(options = {}) {
      const snapshot = await originals.snapshot.call(this, options);
      const gate = gateSetForScope(options?.scope);
      if (gate === null || snapshot === null || typeof snapshot !== 'object') return snapshot;
      const skills = Array.isArray(snapshot.skills) === true ? snapshot.skills : [];
      return { ...snapshot, skills: skills.filter((skill) => gate.has(skill?.name)) };
    },
    async get(skillName, options = {}) {
      const gate = gateSetForScope(options?.scope);
      if (gate !== null && gate.has(skillName) !== true) return undefined;
      return originals.get.call(this, skillName, options);
    },
  };
  registry.list = wrappers.list;
  registry.snapshot = wrappers.snapshot;
  registry.get = wrappers.get;
  const handle = { originals, wrappers };
  registry[WRAP_KEY] = handle;
  logger?.info?.('skill-dock: per-session active-set skill visibility is active');
  return { originals, wrappers, restore: () => restoreWrapped(registry, handle) };
}
