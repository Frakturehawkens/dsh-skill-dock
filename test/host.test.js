import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';

const SID = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function makeSession(sessionId = SID) {
  const events = [];
  const nodes = [];
  return {
    id: sessionId,
    header: { id: sessionId, cwd: '/work' },
    get seq() { return events.length; },
    get surface() { return { nodes }; },
    async readEvents() { return events.slice(); },
    append(type, data, opts) {
      const seq = events.length;
      const event = { seq, type, data, surfaceOp: opts?.surfaceOp ?? 'append' };
      events.push(event);
      if (opts?.surfaceOp !== undefined && typeof opts.surfaceOp === 'object' && opts.surfaceOp.op === 'replace') {
        const start = nodes.indexOf(opts.surfaceOp.startSeq);
        const end = nodes.indexOf(opts.surfaceOp.endSeq);
        if (start === -1 || end === -1 || start > end) throw new Error('bad replace range');
        nodes.splice(start, end - start + 1, seq);
      } else {
        nodes.push(seq);
      }
      return event;
    },
  };
}

function makeSkill(name, resourceBase) {
  return {
    name,
    description: `description for ${name}`,
    provider: 'fake',
    source: 'project-dsh',
    invocation: { modelInvocable: true, userInvocable: true },
    ...(resourceBase === undefined ? {} : { resourceBase }),
    content: `BODY:${name}`,
  };
}

function summaryOf(skill) {
  const { content: _content, ...summary } = skill;
  return summary;
}

async function createHost({
  state,
  definitions = [],
  snapshot = null,
  host = null,
  canSwitch = null,
  session = makeSession(),
  live = true,
  observation = undefined,
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'skill-dock-host-'));
  const home = join(dir, 'home');
  await mkdir(home, { recursive: true });
  const stateFile = join(home, 'skill-dock', 'state.json');
  if (state !== undefined) {
    await mkdir(join(home, 'skill-dock'), { recursive: true });
    await writeFile(stateFile, JSON.stringify({ version: 1, sessions: state }), 'utf8');
  }
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;

  const skillsMap = new Map(definitions.map((skill) => [skill.name, skill]));
  const snapshotCalls = [];
  const getCalls = [];
  const canSwitchCalls = [];
  let canSwitchImpl = canSwitch;
  let observeSessionImpl = async () => observation;
  let disposedObservation = false;
  let currentHost = host;
  const warnings = [];
  const effects = [];
  const routes = [];
  let preStep;
  const agent = { id: session.id, session };
  const liveAgents = new Map(live ? [[session.id, agent]] : []);

  const registry = {
    async list(options = {}) {
      return (await this.snapshot(options)).skills;
    },
    async snapshot(options = {}) {
      snapshotCalls.push(options);
      if (snapshot !== null) return snapshot(skillsMap, options);
      return { skills: [...skillsMap.values()].map(summaryOf), complete: true };
    },
    async get(name, options = {}) {
      getCalls.push({ name, options });
      return skillsMap.get(name);
    },
  };

  const execHostPolicy = {
    localAlias: 'local',
    canSwitchHosts(sessionArg) {
      canSwitchCalls.push(sessionArg);
      return canSwitchImpl?.(sessionArg);
    },
  };

  const makeEffect = () => (fn, label) => {
    const cleanup = fn();
    const entry = { label, cleanup };
    effects.push(entry);
    return () => {
      if (typeof entry.cleanup === 'function') entry.cleanup();
    };
  };
  const effect = makeEffect();
  const scope = {
    effect,
    connection: {
      fetch: {
        register(route) {
          routes.push(route);
          return () => {
            const index = routes.indexOf(route);
            if (index !== -1) routes.splice(index, 1);
          };
        },
      },
    },
  };

  const ctx = {
    logger: { info() {}, warn: (message) => warnings.push(message) },
    skills: registry,
    agents: { get: (id) => liveAgents.get(id) },
    workingDirectory: {
      defaultDirectory: '/work',
      host: () => currentHost ?? undefined,
      ensure: async () => '/work',
    },
    sessionQuery: {
      async observeSession(sessionId) {
        const result = await observeSessionImpl(sessionId);
        if (result !== undefined && result[Symbol.asyncDispose] !== undefined) {
          const original = result[Symbol.asyncDispose];
          result[Symbol.asyncDispose] = async () => {
            disposedObservation = true;
            return original.call(result);
          };
        }
        return result;
      },
    },
    get(name) {
      if (name === 'execHostPolicy') return execHostPolicy;
      if (name === 'agentPresets') return undefined;
      return undefined;
    },
    on(name, handler) {
      if (name === 'agent/pre-step') preStep = handler;
    },
    effect,
    inject(deps, callback) {
      if (deps.includes('connection')) callback(scope);
    },
  };

  apply(ctx);

  async function dispose() {
    try {
      for (const entry of [...effects].reverse()) {
        try {
          if (typeof entry.cleanup === 'function') await entry.cleanup();
        } catch {
          // Cleanup failures must not mask the test assertion.
        }
      }
      effects.length = 0;
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      await rm(dir, { recursive: true, force: true });
    }
  }

  return {
    agent,
    session,
    home,
    dir,
    stateFile,
    skills: registry,
    snapshotCalls,
    getCalls,
    canSwitchCalls,
    warnings,
    routes,
    effects,
    disposedObservation: () => disposedObservation,
    setHost(value) { currentHost = value; },
    setCanSwitch(value) { canSwitchImpl = value; },
    setObservation(fn) { observeSessionImpl = fn; },
    async preStep() {
      const signal = new AbortController().signal;
      return preStep({ agent, signal }, async () => ({ kind: 'continue', messages: [] }));
    },
    async postState(sessionId = session.id) {
      const route = routes.find((item) => item.path === '/api/skill-dock/state');
      const request = new Request('http://localhost/api/skill-dock/state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
      const response = await route.fetch(request);
      return { status: response.status, body: await response.json() };
    },
    dispose,
  };
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function replaceFile(source, target) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

test('pre-step on a remote-only host filters snapshot and falls back get() by host policy', async () => {
  const definitions = [
    makeSkill('local-dir', { kind: 'directory', path: '/local' }),
    makeSkill('box-dir', { kind: 'directory', path: '/box', host: 'box' }),
    makeSkill('url-skill', { kind: 'url', url: 'https://example.test/skill' }),
    makeSkill('opaque-skill', { kind: 'opaque', description: 'managed' }),
  ];
  const active = ['local-dir', 'box-dir', 'url-skill', 'opaque-skill'];
  let complete = true;
  let visible = definitions;
  const host = await createHost({
    state: { [SID]: active },
    definitions,
    host: { id: 'box', cwd: '/srv/work' },
    canSwitch: () => false,
    snapshot: () => ({ skills: visible.map(summaryOf), complete }),
  });
  try {
    const decision = await host.preStep();
    assert.deepEqual(decision.messages.map((message) => message.source.name), ['box-dir', 'url-skill']);
    assert.equal(host.canSwitchCalls.length, 1);
    assert.equal(host.canSwitchCalls[0], host.agent.session);
    assert.equal(host.snapshotCalls[0].host, 'box');
    assert.equal(host.snapshotCalls[0].hostIsOnlyMachine, true);
    assert.equal(host.snapshotCalls[0].switchable, false);
    assert.equal(host.snapshotCalls[0].cwd, '/srv/work');
    assert.equal(host.snapshotCalls[0].scope, host.agent);
    for (const call of host.getCalls) assert.equal(call.options.hostIsOnlyMachine, true);

    // Incomplete discovery: get() is queried for every missing active name,
    // but unusable definitions are still excluded from the injection.
    complete = false;
    visible = [definitions[1]];
    host.getCalls.length = 0;
    const second = await host.preStep();
    assert.deepEqual(second.messages.map((message) => message.source.name), ['box-dir', 'url-skill']);
    const queried = host.getCalls.map((call) => call.name);
    assert.equal(queried.includes('local-dir'), true);
    assert.equal(queried.includes('opaque-skill'), true);
    for (const call of host.getCalls) assert.equal(call.options.hostIsOnlyMachine, true);
  } finally {
    await host.dispose();
  }
});

test('state request preserves local active names while a remote-only host hides them', async () => {
  const local = makeSkill('local-skill', { kind: 'directory', path: '/local' });
  const box = makeSkill('box-skill', { kind: 'directory', path: '/box', host: 'box' });
  const definitions = [local, box];
  let hostRef;
  const host = await createHost({
    state: { [SID]: ['local-skill', 'box-skill'] },
    definitions,
    host: { id: 'box', cwd: '/srv/work' },
    canSwitch: () => false,
    snapshot: (_skills, options) => ({
      skills: (options.hostIsOnlyMachine === true ? [box] : definitions).map(summaryOf),
      complete: true,
    }),
  });
  hostRef = host;
  try {
    const first = await hostRef.postState();
    assert.equal(first.status, 200);
    assert.equal(first.body.ok, true);
    assert.deepEqual(first.body.value.skills.map((skill) => skill.name), ['box-skill']);
    assert.equal(first.body.value.activeCount, 1);
    const onDisk = JSON.parse(await readFile(hostRef.stateFile, 'utf8'));
    assert.deepEqual([...onDisk.sessions[SID]].sort(), ['box-skill', 'local-skill']);

    hostRef.setCanSwitch(() => true);
    const second = await hostRef.postState();
    assert.equal(second.status, 200);
    assert.deepEqual(second.body.value.skills.map((skill) => skill.name).sort(), ['box-skill', 'local-skill']);
    assert.equal(second.body.value.activeCount, 2);
    const stillOnDisk = JSON.parse(await readFile(hostRef.stateFile, 'utf8'));
    assert.deepEqual([...stillOnDisk.sessions[SID]].sort(), ['box-skill', 'local-skill']);
  } finally {
    await hostRef.dispose();
  }
});

test('state pruning waits until the session is fixed to the local host', async () => {
  const local = makeSkill('local-skill', { kind: 'directory', path: '/local' });
  const remote = makeSkill('remote-only', { kind: 'directory', path: '/box', host: 'box' });
  const host = await createHost({
    state: { [SID]: ['local-skill', 'remote-only'] },
    definitions: [local, remote],
    host: { id: 'box', cwd: '/srv/work' },
    canSwitch: () => true,
    snapshot: (_skills, options) => ({
      skills: (options.host === 'box' ? [local, remote] : [local]).map(summaryOf),
      complete: true,
    }),
  });
  try {
    const remoteState = await host.postState();
    assert.equal(remoteState.status, 200);
    assert.deepEqual(remoteState.body.value.skills.map((skill) => skill.name).sort(), ['local-skill', 'remote-only']);
    let onDisk = JSON.parse(await readFile(host.stateFile, 'utf8'));
    assert.deepEqual([...onDisk.sessions[SID]].sort(), ['local-skill', 'remote-only']);

    // Selected host is local again, but switching to a remote host remains allowed.
    host.setHost(null);
    const switchableState = await host.postState();
    assert.equal(switchableState.status, 200);
    assert.deepEqual(switchableState.body.value.skills.map((skill) => skill.name), ['local-skill']);
    onDisk = JSON.parse(await readFile(host.stateFile, 'utf8'));
    assert.deepEqual([...onDisk.sessions[SID]].sort(), ['local-skill', 'remote-only']);

    // Fixed to the single local host: a complete local catalog may now prune.
    host.setCanSwitch(() => false);
    const fixedLocal = await host.postState();
    assert.equal(fixedLocal.status, 200);
    assert.deepEqual(fixedLocal.body.value.skills.map((skill) => skill.name), ['local-skill']);
    onDisk = JSON.parse(await readFile(host.stateFile, 'utf8'));
    assert.deepEqual(onDisk.sessions[SID], ['local-skill']);
  } finally {
    await host.dispose();
  }
});

test('external atomic state edits are watched and the effect cleanup stops watching', async () => {
  const watched = makeSkill('watched-skill', { kind: 'directory', path: '/work/a' });
  const other = makeSkill('other-skill', { kind: 'directory', path: '/work/b' });
  const host = await createHost({
    state: {},
    definitions: [watched, other],
    host: null,
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const scoped = () => host.skills.list({ scope: host.agent });
    assert.deepEqual((await scoped()).map((skill) => skill.name), []);

    const tempFile = host.stateFile + '.tmp';
    await writeFile(tempFile, JSON.stringify({ version: 1, sessions: { [SID]: ['watched-skill'] } }), 'utf8');
    await replaceFile(tempFile, host.stateFile);
    const sawWatched = await waitFor(async () => (await scoped()).some((skill) => skill.name === 'watched-skill'));
    assert.equal(sawWatched, true);

    const watcher = host.effects.find((entry) => entry.label === 'skill-dock: state watcher');
    assert.equal(typeof watcher?.cleanup, 'function');
    await watcher.cleanup();

    await writeFile(tempFile, JSON.stringify({ version: 1, sessions: { [SID]: ['other-skill'] } }), 'utf8');
    await replaceFile(tempFile, host.stateFile);
    await new Promise((resolve) => setTimeout(resolve, 1700));
    assert.deepEqual((await scoped()).map((skill) => skill.name), ['watched-skill']);
  } finally {
    await host.dispose();
  }
});

test('cold session picker reads workingDirectoryHost without hostIsOnlyMachine', async () => {
  const host = await createHost({
    state: {},
    definitions: [makeSkill('cold-skill', { kind: 'directory', path: '/srv/cold' })],
    host: null,
    live: false,
  });
  const observation = {
    header: { id: SID, cwd: '/local' },
    projections: {
      values: {
        workingDirectory: '/local',
        workingDirectoryHost: { id: 'box', cwd: '/srv/work' },
        agentPreset: undefined,
      },
    },
    async [Symbol.asyncDispose]() {},
  };
  host.setObservation(async () => observation);
  try {
    const result = await host.postState();
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
    assert.equal(host.snapshotCalls.length, 1);
    assert.equal(host.snapshotCalls[0].cwd, '/srv/work');
    assert.equal(host.snapshotCalls[0].host, 'box');
    assert.equal(host.snapshotCalls[0].hostIsOnlyMachine, false);
    assert.equal(host.snapshotCalls[0].scope, undefined);
    assert.equal(host.disposedObservation(), true);
  } finally {
    await host.dispose();
  }
});
