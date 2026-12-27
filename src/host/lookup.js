// dsh-skill-dock — per-agent SkillLookupOptions and host-visibility rules.
//
// Mirrors the official skill tool in DSH 0.4: execHostPolicy.canSwitchHosts()
// decides whether the model may switch machines. When it returns false, the
// selected host is the agent's only machine, so only skills reachable on that
// host stay usable.

/**
 * Build SkillLookupOptions for one live agent.
 * @param {object} agent - live agent whose session is being resolved.
 * @param {AbortSignal | undefined} signal - cancellation signal for discovery.
 * @param {{ workingDirectory: object, execHostPolicy?: object }} services - live DSH services.
 * @returns {Promise<object>} SkillLookupOptions compatible with DSH 0.4.
 */
export async function lookupForAgent(agent, signal, { workingDirectory, execHostPolicy }) {
  const canSwitch = execHostPolicy?.canSwitchHosts(agent.session);
  const switchable = canSwitch === true;
  const hostIsOnlyMachine = canSwitch === false;
  const host = workingDirectory.host(agent.session);
  if (host === undefined) {
    return {
      cwd: await workingDirectory.ensure(agent, signal),
      switchable,
      signal,
      scope: agent,
    };
  }
  return {
    cwd: host.cwd,
    host: host.id,
    hostIsOnlyMachine,
    switchable,
    signal,
    scope: agent,
  };
}

/**
 * Whether a discovered skill can be used through the given lookup.
 * Mirrors the official skill tool's usable() check for hostIsOnlyMachine.
 * @param {object} lookup - SkillLookupOptions returned by lookupForAgent().
 * @param {object} skill - skill summary or definition with optional resourceBase.
 * @returns {boolean} true when the skill is usable on this lookup.
 */
export function isUsableForLookup(lookup, skill) {
  if (lookup?.host === undefined || lookup.hostIsOnlyMachine !== true) return true;
  const base = skill?.resourceBase;
  return base === undefined
    || base.kind === 'url'
    || (base.kind === 'directory' && base.host === lookup.host);
}
