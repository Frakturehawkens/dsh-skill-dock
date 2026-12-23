import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_SESSIONS,
  SkillDockStore,
  allowedNames,
  emptyState,
  isActive,
  removeSessionNames,
  sanitizeSkillList,
  sanitizeState,
  serializeState,
  setActive,
  statePath,
} from '../src/host/state.js';

const SID = 'session-11111111-2222-3333-4444-555555555555';
const SID_B = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

test('statePath resolves under the dsh home', () => {
  assert.equal(statePath('C:/x/.dsh').replaceAll('\\', '/').endsWith('.dsh/skill-dock/state.json'), true);
});

test('sanitizeSkillList drops invalid entries, dedupes and sorts', () => {
  assert.deepEqual(sanitizeSkillList(['b-skill', 'Bad Name', 'a-skill', 'b-skill', 7, null, 'a-skill']), ['a-skill', 'b-skill']);
  assert.equal(sanitizeSkillList('not-an-array'), undefined);
  assert.deepEqual(sanitizeSkillList([]), []);
  assert.equal(sanitizeSkillList(Array.from({ length: 900 }, (_, i) => `skill-${i}`)).length, 500);
});

test('sanitizeState is fail-closed for damaged documents', () => {
  assert.deepEqual(sanitizeState(null), emptyState());
  assert.deepEqual(sanitizeState([]), emptyState());
  assert.deepEqual(sanitizeState({ sessions: [] }), emptyState());
  assert.deepEqual(sanitizeState({ sessions: { [SID]: 'a-skill' } }), emptyState());
  assert.deepEqual(sanitizeState({ sessions: { 'bad id': ['a-skill'], [SID]: ['b-skill', 'bad name', 'a-skill'] } }), {
    version: 1,
    sessions: { [SID]: ['a-skill', 'b-skill'] },
  });
  assert.deepEqual(sanitizeState({ version: 1, sessions: { [SID]: [] } }), emptyState());
});

test('sanitizeState keeps at most MAX_SESSIONS sessions', () => {
  const sessions = {};
  for (let i = 0; i < MAX_SESSIONS + 20; i += 1) sessions[`session-${i}`] = ['a-skill'];
  const clean = sanitizeState({ sessions });
  assert.equal(Object.keys(clean.sessions).length, MAX_SESSIONS);
  assert.equal(Object.hasOwn(clean.sessions, 'session-0'), false);
});

test('setActive is pure and keeps sessions sorted', () => {
  const base = emptyState();
  const on = setActive(base, SID, 'zeta', true);
  assert.deepEqual(base.sessions, {});
  assert.deepEqual(on.sessions[SID], ['zeta']);
  const more = setActive(on, SID, 'alpha', true);
  assert.deepEqual(more.sessions[SID], ['alpha', 'zeta']);
  assert.equal(isActive(more, SID, 'alpha'), true);
  assert.equal(isActive(more, SID_B, 'alpha'), false);
  assert.deepEqual([...allowedNames(more, SID_B)], []);
  const off = setActive(more, SID, 'alpha', false);
  assert.deepEqual(off.sessions[SID], ['zeta']);
  const empty = setActive(off, SID, 'zeta', false);
  assert.equal(Object.hasOwn(empty.sessions, SID), false);
  assert.throws(() => setActive(base, 'bad id!', 'a-skill', true), RangeError);
  assert.throws(() => setActive(base, SID, 'Bad Name', true), RangeError);
});

test('setActive moves a touched session to the end and evicts the oldest', () => {
  const sessions = {};
  for (let i = 0; i < MAX_SESSIONS; i += 1) sessions[`session-${i}`] = ['a-skill'];
  const state = { version: 1, sessions };
  const next = setActive(state, 'session-0', 'b-skill', true);
  assert.equal(Object.hasOwn(next.sessions, 'session-0'), true);
  assert.deepEqual(next.sessions['session-0'], ['a-skill', 'b-skill']);
  const added = setActive(next, 'session-new', 'a-skill', true);
  assert.equal(Object.hasOwn(added.sessions, 'session-1'), false);
  assert.equal(Object.hasOwn(added.sessions, 'session-0'), true);
  assert.equal(Object.keys(added.sessions).length, MAX_SESSIONS);
});

test('removeSessionNames returns the same object for a no-op', () => {
  const state = setActive(emptyState(), SID, 'a-skill', true);
  assert.equal(removeSessionNames(state, SID, ['other-skill']), state);
  assert.equal(removeSessionNames(state, SID_B, ['a-skill']), state);
  assert.deepEqual(removeSessionNames(state, SID, ['a-skill']), emptyState());
});

test('serializeState is deterministic', () => {
  let state = setActive(emptyState(), SID_B, 'b-skill', true);
  state = setActive(state, SID, 'a-skill', true);
  const text = serializeState(state);
  assert.equal(text.includes(`${SID}\n`), false);
  assert.equal(text.indexOf(SID) < text.indexOf(SID_B), true);
  assert.equal(text.endsWith('\n'), true);
});

test('store persists atomically and survives reload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skill-dock-state-'));
  try {
    const file = join(dir, 'skill-dock', 'state.json');
    const warns = [];
    const store = new SkillDockStore(file, { warn: (m) => warns.push(m) });
    assert.deepEqual(await store.ensureLoaded(), emptyState());
    await store.update((s) => setActive(s, SID, 'a-skill', true));
    assert.equal(isActive(store.state, SID, 'a-skill'), true);
    const raw = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(raw, { version: 1, sessions: { [SID]: ['a-skill'] } });
    const leftovers = (await readdir(join(dir, 'skill-dock'))).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
    assert.deepEqual(warns, []);

    const second = new SkillDockStore(file);
    await second.ensureLoaded();
    assert.equal(isActive(second.state, SID, 'a-skill'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('corrupted state falls back to empty and warns', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skill-dock-state-'));
  try {
    const file = join(dir, 'state.json');
    await writeFile(file, '{not json', 'utf8');
    const warns = [];
    const store = new SkillDockStore(file, { warn: (m) => warns.push(m) });
    assert.deepEqual(await store.ensureLoaded(), emptyState());
    assert.equal(warns.length, 1);
    assert.match(warns[0], /not valid JSON/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('concurrent updates are serialized and never lose a toggle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skill-dock-state-'));
  try {
    const store = new SkillDockStore(join(dir, 'state.json'));
    await Promise.all([
      store.update((s) => setActive(s, SID, 'a-skill', true)),
      store.update((s) => setActive(s, SID, 'b-skill', true)),
      store.update((s) => setActive(s, SID_B, 'c-skill', true)),
    ]);
    assert.deepEqual(store.state.sessions[SID], ['a-skill', 'b-skill']);
    assert.deepEqual(store.state.sessions[SID_B], ['c-skill']);
    const disk = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(disk.sessions[SID], ['a-skill', 'b-skill']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed mutation does not change memory state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skill-dock-state-'));
  try {
    const file = join(dir, 'state.json');
    const store = new SkillDockStore(file);
    await store.ensureLoaded();
    await assert.rejects(store.update(() => {
      throw new Error('boom');
    }), /boom/);
    assert.deepEqual(store.state, emptyState());
    await store.update((s) => setActive(s, SID, 'a-skill', true));
    assert.equal(isActive(store.state, SID, 'a-skill'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('reload picks up an externally edited document', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skill-dock-state-'));
  try {
    const file = join(dir, 'state.json');
    const store = new SkillDockStore(file);
    await store.ensureLoaded();
    await writeFile(file, JSON.stringify({ version: 1, sessions: { [SID]: ['ext-skill'] } }), 'utf8');
    await store.reload();
    assert.deepEqual(store.state.sessions[SID], ['ext-skill']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
