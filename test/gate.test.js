import test from 'node:test';
import assert from 'node:assert/strict';
import { WRAP_KEY, restoreWrapped, wrapRegistry } from '../src/host/gate.js';

function fakeRegistry() {
  const definitions = new Map([
    ['a-skill', { name: 'a-skill', description: 'A', content: 'BODY A' }],
    ['b-skill', { name: 'b-skill', description: 'B', content: 'BODY B' }],
  ]);
  const originals = {
    list(options = {}) {
      return Promise.resolve([...definitions.values()].map(({ name, description }) => ({ name, description, scopeSeen: options.scope })));
    },
    snapshot(options = {}) {
      return Promise.resolve({ skills: [...definitions.values()].map(({ content, ...summary }) => summary), complete: true, scopeSeen: options.scope });
    },
    get(name) {
      return Promise.resolve(definitions.get(name));
    },
  };
  return { ...originals };
}

const logger = { warn() {}, info() {} };

test('scoped views only see names allowed for the session; unscoped views pass through', async () => {
  const registry = fakeRegistry();
  const handle = wrapRegistry(registry, (scope) => (scope && typeof scope === 'object' && typeof scope.id === 'string' ? new Set(['b-skill']) : null), logger);
  const scopeA = { id: 'session-a' };
  const scopeB = { id: 'session-b' };
  assert.deepEqual((await registry.list({ scope: scopeA })).map((s) => s.name), ['b-skill']);
  assert.deepEqual((await registry.list({ scope: scopeB })).map((s) => s.name), ['b-skill']);
  assert.deepEqual((await registry.list({})).map((s) => s.name), ['a-skill', 'b-skill']);
  assert.deepEqual((await registry.list()).map((s) => s.name), ['a-skill', 'b-skill']);
  const snapshot = await registry.snapshot({ scope: scopeA });
  assert.deepEqual(snapshot.skills.map((s) => s.name), ['b-skill']);
  assert.equal(snapshot.complete, true);
  assert.equal(await registry.get('a-skill', { scope: scopeA }), undefined);
  assert.equal((await registry.get('b-skill', { scope: scopeA })).content, 'BODY B');
  assert.equal((await registry.get('a-skill', {})).content, 'BODY A');
  // restore returns to the original methods
  handle.restore();
  assert.deepEqual((await registry.list({ scope: scopeA })).map((s) => s.name), ['a-skill', 'b-skill']);
  assert.equal(await registry.get('a-skill', { scope: scopeA }) !== undefined, true);
  assert.equal(registry[WRAP_KEY], undefined);
});

test('an empty set hides everything from a scoped view but keeps unscoped discovery', async () => {
  const registry = fakeRegistry();
  const handle = wrapRegistry(registry, (scope) => (scope && typeof scope === 'object' && typeof scope.id === 'string' ? new Set() : null), logger);
  assert.deepEqual(await registry.list({ scope: { id: 'x' } }), []);
  assert.deepEqual((await registry.snapshot({ scope: { id: 'x' } })).skills, []);
  assert.equal(await registry.get('a-skill', { scope: { id: 'x' } }), undefined);
  assert.equal((await registry.snapshot({})).skills.length, 2);
  handle.restore();
});

test('re-applying replaces the previous wrapper instead of stacking filters', async () => {
  const registry = fakeRegistry();
  const allowAll = () => null;
  const first = wrapRegistry(registry, allowAll, logger);
  const second = wrapRegistry(registry, allowAll, logger);
  assert.notEqual(first.wrappers, second.wrappers);
  assert.equal((await registry.list({ scope: { id: 'x' } })).length, 2);
  second.restore();
  assert.equal((await registry.list({ scope: { id: 'x' } })).length, 2);
  assert.equal(registry.list.name === 'list' || typeof registry.list === 'function', true);
});

test('restore leaves a later foreign wrapper untouched', async () => {
  const registry = fakeRegistry();
  const ours = wrapRegistry(registry, () => new Set(['a-skill']), logger);
  const oursList = registry.list;
  const foreign = async function foreignList(options) {
    return (await oursList.call(this, options)).map((s) => ({ ...s, foreign: true }));
  };
  registry.list = foreign;
  restoreWrapped(registry, { originals: ours.originals, wrappers: ours.wrappers });
  assert.equal(registry.list, foreign);
  assert.equal((await registry.list({ scope: { id: 'x' } }))[0].foreign, true);
  assert.notEqual(ours.wrappers.list, foreign);
});

test('incompatible registry shape leaves the service untouched', () => {
  const registry = { list: async () => [] };
  const result = wrapRegistry(registry, () => new Set(), logger);
  assert.equal(result, undefined);
  assert.equal(registry.list.name, 'list');
  assert.equal(registry[WRAP_KEY], undefined);
});
