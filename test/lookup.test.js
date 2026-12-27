import test from 'node:test';
import assert from 'node:assert/strict';
import { isUsableForLookup, lookupForAgent } from '../src/host/lookup.js';

function fakeAgent(session = { id: 'session-a' }) {
  return { session };
}

function fakeWorkingDirectory({ host, cwd = 'C:\\work' } = {}) {
  const calls = { host: 0, ensure: 0 };
  return {
    calls,
    host(session) {
      calls.host += 1;
      return host;
    },
    async ensure(agent, signal) {
      calls.ensure += 1;
      return cwd;
    },
  };
}

test('lookupForAgent uses local cwd when the session has no execution host', async () => {
  const agent = fakeAgent();
  const signal = new AbortController().signal;
  const workingDirectory = fakeWorkingDirectory();
  let seenSession;
  const execHostPolicy = { canSwitchHosts: (session) => { seenSession = session; return true; } };
  const lookup = await lookupForAgent(agent, signal, { workingDirectory, execHostPolicy });
  assert.deepEqual(lookup, { cwd: 'C:\\work', switchable: true, signal, scope: agent });
  assert.equal(seenSession, agent.session);
  assert.equal(workingDirectory.calls.host, 1);
  assert.equal(workingDirectory.calls.ensure, 1);
});

test('lookupForAgent forwards host and hostIsOnlyMachine from execHostPolicy', async () => {
  const agent = fakeAgent();
  const signal = new AbortController().signal;
  const host = { id: 'box', cwd: '/srv/work' };
  const workingDirectory = fakeWorkingDirectory({ host });

  const switchable = await lookupForAgent(agent, signal, {
    workingDirectory,
    execHostPolicy: { canSwitchHosts: () => true },
  });
  assert.deepEqual(switchable, {
    cwd: '/srv/work',
    host: 'box',
    hostIsOnlyMachine: false,
    switchable: true,
    signal,
    scope: agent,
  });
  assert.equal(workingDirectory.calls.ensure, 0);

  const onlyMachine = await lookupForAgent(agent, signal, {
    workingDirectory,
    execHostPolicy: { canSwitchHosts: () => false },
  });
  assert.deepEqual(onlyMachine, {
    cwd: '/srv/work',
    host: 'box',
    hostIsOnlyMachine: true,
    switchable: false,
    signal,
    scope: agent,
  });
});

test('lookupForAgent defaults to non-switchable when execHostPolicy is absent', async () => {
  const agent = fakeAgent();
  const signal = new AbortController().signal;
  const host = { id: 'box', cwd: '/srv/work' };
  const lookup = await lookupForAgent(agent, signal, {
    workingDirectory: fakeWorkingDirectory({ host }),
    execHostPolicy: undefined,
  });
  assert.deepEqual(lookup, {
    cwd: '/srv/work',
    host: 'box',
    hostIsOnlyMachine: false,
    switchable: false,
    signal,
    scope: agent,
  });
});

test('isUsableForLookup follows hostIsOnlyMachine rules', () => {
  const local = { id: 'local' };
  assert.equal(isUsableForLookup({ cwd: '/a', scope: local }, { resourceBase: { kind: 'directory', path: '/a' } }), true);
  assert.equal(isUsableForLookup({ cwd: '/a', host: 'box', scope: local }, { resourceBase: { kind: 'directory', path: '/a' } }), true);
  assert.equal(isUsableForLookup({ cwd: '/a', host: 'box', hostIsOnlyMachine: false, scope: local }, { resourceBase: { kind: 'directory', path: '/a' } }), true);
  assert.equal(isUsableForLookup({ cwd: '/a', host: 'box', hostIsOnlyMachine: false, scope: local }, { resourceBase: { kind: 'opaque', description: 'managed' } }), true);
  const onlyBox = { cwd: '/a', host: 'box', hostIsOnlyMachine: true, switchable: false, scope: local };
  assert.equal(isUsableForLookup(onlyBox, {}), true);
  assert.equal(isUsableForLookup(onlyBox, { resourceBase: { kind: 'url', url: 'https://example.test' } }), true);
  assert.equal(isUsableForLookup(onlyBox, { resourceBase: { kind: 'directory', path: '/a', host: 'box' } }), true);
  assert.equal(isUsableForLookup(onlyBox, { resourceBase: { kind: 'directory', path: '/a' } }), false);
  assert.equal(isUsableForLookup(onlyBox, { resourceBase: { kind: 'directory', path: '/a', host: 'other' } }), false);
  assert.equal(isUsableForLookup(onlyBox, { resourceBase: { kind: 'opaque', description: 'manager' } }), false);
});
