// dsh-skill-dock — Host half.
//
// A lightweight per-session skill dock: every skill starts OFF for a session.
// Turning one ON makes the skills registry expose it to that session's scoped
// views (catalog, `skill` tool, `/name`) AND injects the full rendered
// <skill_content> into the active context on the next model step, exactly as a
// `/name` invocation would. Turning it OFF replaces our injected message on
// the session surface with a short tombstone, so the old body is no longer
// part of the derived model request.
//
// Forked from wyf0931/dsh-skill-gate (MIT). See LICENSE and README for origin.
//
// The package deliberately imports nothing from @deepseek-ai/*: profile-installed
// bundles cannot rely on resolving the application's runtime packages, and
// every capability needed is reachable as an injected Cordis service.
import { homedir } from 'node:os';
import { unwatchFile, watchFile } from 'node:fs';
import { join, resolve } from 'node:path';
import { SkillDockStore, SKILL_NAME, removeSessionNames, setActive, statePath } from './src/host/state.js';
import { buildInjectionMessage, locatedResourceBase } from './src/host/messages.js';
import { applyRemovals, planForSession } from './src/host/engine.js';
import { wrapRegistry } from './src/host/gate.js';
import { isUsableForLookup, lookupForAgent } from './src/host/lookup.js';

/** Cordis plugin id, also the loader row id in cordis.patch.yml. */
const name = 'skill-dock';
/** Hard dependencies; everything else is optional and read defensively. */
const inject = ['skills', 'agents', 'workingDirectory', 'sessionQuery'];

/** Dispose a session observation or preset lease without throwing. */
async function disposeHeld(held) {
  try {
    const asyncDispose = held?.[Symbol.asyncDispose];
    if (typeof asyncDispose === 'function') return await asyncDispose.call(held);
    const syncDispose = held?.[Symbol.dispose];
    if (typeof syncDispose === 'function') syncDispose.call(held);
  } catch {}
}

function isKebabSkillName(value) {
  return typeof value === 'string' && value.length <= 200 && SKILL_NAME.test(value) === true;
}

/**
 * Follow external edits to the persisted state. Node's stat polling watches an
 * absent path and survives atomic tmp+rename replacement; Cordis 4.3 no longer
 * provides ctx.watch(). Cleanup always runs through the plugin effect.
 */
function observeStateFile(ctx, file, store, warn) {
  const onStateFile = () => {
    void store.reload().catch((error) => {
      warn(`skill-dock: state reload failed: ${String(error?.message ?? error)}`);
    });
  };
  ctx.effect(() => {
    watchFile(file, { persistent: false, interval: 1000 }, onStateFile);
    return () => unwatchFile(file, onStateFile);
  }, 'skill-dock: state watcher');
}

function apply(ctx) {
  const logger = ctx.logger ?? {};
  const warn = (message) => {
    try { logger.warn?.(message); } catch {}
  };
  const info = (message) => {
    try { logger.info?.(message); } catch {}
  };

  // ---------- persisted per-session active-set ----------
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh');
  const file = statePath(home);
  const store = new SkillDockStore(file, { warn });
  void store.ensureLoaded();
  observeStateFile(ctx, file, store, warn);

  // ---------- gate: scoped views see only the session's enabled names ----------
  const gateSetForScope = (scope) => {
    if (scope === null || typeof scope !== 'object') return null;
    const sessionId = scope.id;
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    const record = store.state.sessions[sessionId];
    return new Set(Array.isArray(record) === true ? record : []);
  };
  const registry = ctx.skills;
  const wrapped = wrapRegistry(registry, gateSetForScope, logger);
  if (wrapped !== undefined) ctx.effect(() => () => wrapped.restore(), 'skill-dock: skills wrapper');

  // ---------- session view for the picker and the pre-step engine ----------
  const defaultPresetScope = async () => {
    const presets = ctx.get('agentPresets');
    if (presets === undefined) return {};
    try {
      const preset = await presets.resolve();
      const lease = await presets.acquireScope(preset.id);
      return { scope: lease?.key, lease };
    } catch {
      return {};
    }
  };

  /**
   * Resolve the directory and skills view for one session. Live agents keep
   * their ensured cwd and their own scope; cold sessions read the projected log
   * and borrow a standing preset scope (the same shape the session skill
   * catalog remote uses). A log the query service does not know yet falls back
   * to the default directory and preset scope.
   */
  const sessionContextOf = async (sessionId) => {
    const live = sessionId === undefined ? undefined : ctx.agents.get(sessionId);
    if (live !== undefined) {
      const lookup = await lookupForAgent(live, undefined, {
        workingDirectory: ctx.workingDirectory,
        execHostPolicy: ctx.get('execHostPolicy'),
      });
      return {
        cwd: lookup.cwd,
        scope: live,
        host: lookup.host,
        hostIsOnlyMachine: lookup.hostIsOnlyMachine === true,
        switchable: lookup.switchable === true,
        live,
        lease: undefined,
      };
    }
    let cwd;
    let agentPreset;
    let host;
    if (sessionId !== undefined) {
      let observation;
      try {
        observation = await ctx.sessionQuery.observeSession(sessionId);
      } catch {
        observation = undefined;
      }
      if (observation !== undefined) {
        try {
          if (observation?.projections !== undefined) {
            const values = observation.projections.values;
            const hostDirectory = values?.workingDirectoryHost;
            if (typeof hostDirectory?.id === 'string' && hostDirectory.id !== ''
              && typeof hostDirectory?.cwd === 'string' && hostDirectory.cwd !== '') {
              host = hostDirectory;
            }
            cwd = host?.cwd ?? values?.workingDirectory ?? observation.header?.cwd ?? ctx.workingDirectory.defaultDirectory;
            agentPreset = values?.agentPreset ?? undefined;
          }
        } finally {
          await disposeHeld(observation);
        }
      }
    }
    if (cwd === undefined) cwd = ctx.workingDirectory.defaultDirectory;
    let scope;
    let lease;
    if (agentPreset !== undefined) {
      const presets = ctx.get('agentPresets');
      if (presets !== undefined) {
        try {
          lease = await presets.acquireScope(agentPreset);
          scope = lease?.key;
        } catch {
          lease = undefined;
        }
      }
    }
    if (scope === undefined) {
      const fallback = await defaultPresetScope();
      scope = fallback.scope;
      if (lease === undefined) lease = fallback.lease;
    }
    // A cold session has no live Session for canSwitchHosts(); keep both host
    // and local roots visible in the picker and let pre-step enforce the live policy.
    return {
      cwd,
      scope,
      host: host?.id,
      hostIsOnlyMachine: false,
      switchable: false,
      live: undefined,
      lease,
    };
  };

  /**
   * Every discovered skill a session's composition can see, read through the
   * unwrapped snapshot so the picker always lists the whole universe even while
   * a session's gate is active. Unlike upstream skill-gate, skills that are
   * globally disabled (neither model- nor user-invocable) stay in the list as
   * read-only entries: the dock shows them locked instead of hiding them.
   */
  const universeOf = async (sessionContext) => {
    const presets = ctx.get('agentPresets');
    const target = sessionContext.live !== undefined ? presets?.serviceFor?.(sessionContext.live, 'skills') ?? registry : registry;
    const options = { cwd: sessionContext.cwd };
    if (sessionContext.scope !== undefined) options.scope = sessionContext.scope;
    if (typeof sessionContext.host === 'string' && sessionContext.host !== '') {
      options.host = sessionContext.host;
      options.hostIsOnlyMachine = sessionContext.hostIsOnlyMachine === true;
    }
    const snapshotMethod = wrapped?.originals?.snapshot ?? registry.snapshot;
    let snapshot;
    try {
      snapshot = await snapshotMethod.call(target, options);
    } catch (error) {
      warn(`skill-dock: skill discovery failed: ${String(error?.message ?? error)}`);
      snapshot = { skills: [], complete: false };
    }
    const listed = Array.isArray(snapshot?.skills) === true ? snapshot.skills : [];
    const lookup = {
      host: sessionContext.host,
      hostIsOnlyMachine: sessionContext.hostIsOnlyMachine === true,
    };
    const skills = [];
    const knownNames = new Set();
    const seen = new Set();
    for (const skill of listed) {
      if (skill === null || typeof skill !== 'object') continue;
      if (isKebabSkillName(skill.name) !== true) continue;
      knownNames.add(skill.name);
      if (isUsableForLookup(lookup, skill) !== true) continue;
      if (seen.has(skill.name) === true) continue;
      seen.add(skill.name);
      const modelInvocable = skill.invocation?.modelInvocable !== false;
      const userInvocable = skill.invocation?.userInvocable !== false;
      const available = modelInvocable || userInvocable;
      skills.push({
        name: skill.name,
        description: typeof skill.description === 'string' ? skill.description : '',
        source: typeof skill.source === 'string' && skill.source !== '' ? skill.source : 'other',
        provider: typeof skill.provider === 'string' ? skill.provider : '',
        ...typeof skill.path === 'string' && skill.path !== '' ? { path: skill.path } : {},
        modelInvocable,
        userInvocable,
        available,
        globallyDisabled: available !== true,
      });
    }
    skills.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    return { skills, knownNames, complete: snapshot?.complete !== false };
  };

  /** Build the fresh picker snapshot returned by both API routes. */
  const buildValue = (sessionId, skills) => {
    const enabled = new Set(Array.isArray(store.state.sessions[sessionId]) === true ? store.state.sessions[sessionId] : []);
    const view = skills.map((skill) => ({
      ...skill,
      active: skill.available === true && enabled.has(skill.name),
    }));
    return {
      sessionId,
      skills: view,
      activeCount: view.filter((skill) => skill.active === true).length,
      total: view.length,
    };
  };

  /** Full definitions for the session's state names that are usable right now. */
  const effectiveActive = async (agent, signal) => {
    const sessionId = agent.session.id;
    const names = store.state.sessions[sessionId];
    if (Array.isArray(names) !== true || names.length === 0) return { names: new Set(), definitions: new Map(), lookup: undefined };
    const lookup = await lookupForAgent(agent, signal, {
      workingDirectory: ctx.workingDirectory,
      execHostPolicy: ctx.get('execHostPolicy'),
    });
    const snapshot = await ctx.skills.snapshot(lookup);
    const definitions = new Map();
    const listed = Array.isArray(snapshot?.skills) === true ? snapshot.skills : [];
    for (const skill of listed) {
      if (skill === null || typeof skill !== 'object' || isKebabSkillName(skill.name) !== true) continue;
      if (isUsableForLookup(lookup, skill) !== true) continue;
      if (skill.invocation?.modelInvocable === false && skill.invocation?.userInvocable === false) continue;
      definitions.set(skill.name, skill);
    }
    // An incomplete discovery may miss a skill that is merely unconfirmed right
    // now. Double-check those names with get() before treating them as gone.
    if (snapshot?.complete === false) {
      for (const name of names) {
        if (definitions.has(name) === true) continue;
        try {
          const skill = await ctx.skills.get(name, lookup);
          if (skill === undefined) continue;
          if (isUsableForLookup(lookup, skill) !== true) continue;
          if (skill.invocation?.modelInvocable === false && skill.invocation?.userInvocable === false) continue;
          definitions.set(name, skill);
        } catch {}
      }
    }
    return { names: new Set(definitions.keys()), definitions, lookup };
  };

  // ---------- context engine: reconcile before the step, inject through the decision ----------
  ctx.on('agent/pre-step', async (payload, next) => {
    const { agent, signal } = payload;
    const session = agent.session;
    await store.ensureLoaded();

    let effective;
    try {
      effective = await effectiveActive(agent, signal);
    } catch (error) {
      warn(`skill-dock: active-skill lookup failed for ${session.id}: ${String(error?.message ?? error)}`);
      effective = undefined;
    }

    // Removals run before the rest of the step: an OFF skill must already be
    // absent from the surface when this step's request is derived.
    if (effective !== undefined) {
      try {
        const plan = await planForSession(session, effective.names);
        if (plan.removals.length > 0) {
          const applied = await applyRemovals(session, plan.removals);
          if (applied.length > 0) info(`skill-dock: unloaded ${[...new Set(applied.map((item) => item.name))].join(', ')} for ${session.id}`);
        }
      } catch (error) {
        warn(`skill-dock: unload failed for ${session.id}: ${String(error?.message ?? error)}`);
      }
    }

    const decision = await next();
    if (decision.kind === 'reject' || effective === undefined) return decision;
    signal.throwIfAborted?.();

    let missing;
    try {
      missing = (await planForSession(session, effective.names)).missing;
    } catch (error) {
      warn(`skill-dock: reconcile planning failed for ${session.id}: ${String(error?.message ?? error)}`);
      return decision;
    }
    if (missing.length === 0) return decision;

    const messages = [];
    for (const skillName of missing) {
      let skill = effective.definitions.get(skillName);
      if (typeof skill?.content !== 'string') {
        try {
          skill = await ctx.skills.get(skillName, effective.lookup);
        } catch (error) {
          warn(`skill-dock: cannot read skill "${skillName}" for ${session.id}: ${String(error?.message ?? error)}`);
          continue;
        }
      }
      if (skill === undefined || typeof skill.content !== 'string') continue;
      if (isUsableForLookup(effective.lookup, skill) !== true) continue;
      if (skill.invocation?.modelInvocable === false && skill.invocation?.userInvocable === false) continue;
      try {
        const located = {
          ...skill,
          resourceBase: locatedResourceBase(skill.resourceBase, effective.lookup, ctx.get('execHostPolicy')),
        };
        messages.push(buildInjectionMessage(located));
      } catch (error) {
        warn(`skill-dock: cannot build injection for "${skillName}": ${String(error?.message ?? error)}`);
      }
    }
    if (messages.length === 0) return decision;
    info(`skill-dock: injected ${messages.map((message) => message.source.name).join(', ')} for ${session.id}`);
    return { ...decision, messages: [...decision.messages, ...messages] };
  });

  // ---------- authenticated Fetch routes ----------
  const jsonResponse = (payload, status = 200) => Response.json(payload, {
    status,
    headers: { 'cache-control': 'no-store' },
  });
  const ok = (value) => jsonResponse({ ok: true, value });
  const failure = (status, code, message) => jsonResponse({ ok: false, error: { code, message } }, status);
  const readJsonBody = async (request) => {
    try {
      const body = await request.json();
      return body !== null && typeof body === 'object' && Array.isArray(body) !== true ? body : {};
    } catch {
      return {};
    }
  };
  const sessionIdOf = (body) => (typeof body.sessionId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(body.sessionId) ? body.sessionId : undefined);

  const handleState = async (request) => {
    const body = await readJsonBody(request);
    const sessionId = sessionIdOf(body);
    if (sessionId === undefined) return failure(400, 'skill-dock/bad-request', 'sessionId must be a valid session identifier');
    const sessionContext = await sessionContextOf(sessionId);
    try {
      const universe = await universeOf(sessionContext);
      // Only a live single-local-host catalog covers every accessible skill.
      // Host-scoped, switchable, and cold snapshots miss other machines, so
      // pruning from them would drop valid choices when the host changes.
      const mayPrune = sessionContext.live !== undefined
        && sessionContext.host === undefined
        && sessionContext.hostIsOnlyMachine !== true
        && sessionContext.switchable !== true;
      if (universe.complete === true && mayPrune) {
        const known = universe.knownNames;
        const record = store.state.sessions[sessionId];
        const dead = (Array.isArray(record) === true ? record : []).filter((skillName) => known.has(skillName) !== true);
        if (dead.length > 0) {
          try {
            await store.update((previous) => removeSessionNames(previous, sessionId, dead));
          } catch (error) {
            warn(`skill-dock: could not prune dead names for ${sessionId}: ${String(error?.message ?? error)}`);
          }
        }
      }
      return ok(buildValue(sessionId, universe.skills));
    } catch (error) {
      warn(`skill-dock: state request failed for ${sessionId}: ${String(error?.message ?? error)}`);
      return failure(500, 'skill-dock/state-failed', String(error?.message ?? error));
    } finally {
      await disposeHeld(sessionContext.lease);
    }
  };

  const handleSet = async (request) => {
    const body = await readJsonBody(request);
    const sessionId = sessionIdOf(body);
    if (sessionId === undefined) return failure(400, 'skill-dock/bad-request', 'sessionId must be a valid session identifier');
    if (isKebabSkillName(body.name) !== true) return failure(400, 'skill-dock/bad-request', 'name must be a kebab-case skill name');
    if (typeof body.enabled !== 'boolean') return failure(400, 'skill-dock/bad-request', 'enabled must be a boolean');
    const sessionContext = await sessionContextOf(sessionId);
    try {
      const universe = await universeOf(sessionContext);
      const found = universe.skills.find((skill) => skill.name === body.name);
      if (body.enabled === true) {
        if (found === undefined) return failure(404, 'skill-dock/unknown-skill', `unknown skill "${body.name}"`);
        if (found.available !== true) return failure(409, 'skill-dock/skill-globally-disabled', `skill "${body.name}" is disabled globally`);
      }
      try {
        await store.update((previous) => setActive(previous, sessionId, body.name, body.enabled));
      } catch (error) {
        warn(`skill-dock: cannot persist state: ${String(error?.message ?? error)}`);
        return failure(500, 'skill-dock/persist-failed', `Could not save the session skill state: ${String(error?.message ?? error)}`);
      }
      return ok(buildValue(sessionId, universe.skills));
    } catch (error) {
      warn(`skill-dock: set request failed for ${sessionId}: ${String(error?.message ?? error)}`);
      return failure(500, 'skill-dock/set-failed', String(error?.message ?? error));
    } finally {
      await disposeHeld(sessionContext.lease);
    }
  };

  ctx.inject(['connection'], (scope) => {
    const registerRoute = (path, handler) => {
      const dispose = scope.connection.fetch.register({ path, methods: ['POST'], requestBody: 'buffered', fetch: handler });
      scope.effect(() => () => {
        void dispose();
      }, `skill-dock: route ${path}`);
    };
    registerRoute('/api/skill-dock/state', async (request) => {
      try {
        await store.ensureLoaded();
        return await handleState(request);
      } catch (error) {
        return failure(500, 'skill-dock/state-failed', String(error?.message ?? error));
      }
    });
    registerRoute('/api/skill-dock/set', async (request) => {
      try {
        await store.ensureLoaded();
        return await handleSet(request);
      } catch (error) {
        return failure(500, 'skill-dock/set-failed', String(error?.message ?? error));
      }
    });
  });

  info(`skill-dock: host active; state file ${resolve(file)}`);
}

export { apply, inject, name };
