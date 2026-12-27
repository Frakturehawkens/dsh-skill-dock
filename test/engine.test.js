import test from 'node:test';
import assert from 'node:assert/strict';
import { applyRemovals, planForSession, planReconcile, visibleOwned } from '../src/host/engine.js';
import { buildInjectionMessage, buildTombstoneMessage, classifyOwnedEvent } from '../src/host/messages.js';

const skill = { name: 'demo-skill', provider: 'filesystem', content: 'BODY' };

/** Tiny in-memory stand-in for the parts of Session the engine touches. */
function fakeSession() {
  const events = [];
  const nodes = [];
  return {
    events,
    get surface() { return { nodes }; },
    seq: 0,
    async readEvents(from = 0, to = this.events.length) { return this.events.slice(from, to); },
    push(type, data, surfaceOp = 'append') {
      const seq = this.seq;
      this.seq += 1;
      const event = { seq, type, data, surfaceOp };
      events.push(event);
      if (surfaceOp !== null && typeof surfaceOp === 'object' && surfaceOp.op === 'replace') {
        const startIdx = nodes.indexOf(surfaceOp.startSeq);
        const endIdx = nodes.indexOf(surfaceOp.endSeq);
        if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) throw new Error('bad replace range');
        nodes.splice(startIdx, endIdx - startIdx + 1, seq);
      } else {
        nodes.push(seq);
      }
      return event;
    },
    append(type, data, opts) {
      return this.push(type, data, opts?.surfaceOp ?? 'append');
    },
  };
}

function addInjection(session, name) {
  return session.push('user/message', buildInjectionMessage({ ...skill, name }, { id: `inj-${name}-${session.seq}` }));
}

test('new session with no injections lists every active skill as missing', () => {
  const plan = planReconcile([], ['b-skill', 'a-skill']);
  assert.deepEqual(plan, { removals: [], missing: ['a-skill', 'b-skill'] });
});

test('visible injection of an active skill is kept; extra injections are duplicates', async () => {
  const session = fakeSession();
  addInjection(session, 'a-skill');
  addInjection(session, 'a-skill');
  const plan = await planForSession(session, ['a-skill']);
  assert.deepEqual(plan.missing, []);
  assert.equal(plan.removals.length, 1);
  assert.equal(plan.removals[0].reason, 'duplicate');
  assert.equal(plan.removals[0].seq, 1);
});

test('injection of an inactive skill is scheduled for removal; a tombstone is not an injection', async () => {
  const session = fakeSession();
  addInjection(session, 'a-skill');
  addInjection(session, 'b-skill');
  assert.deepEqual(await planForSession(session, ['b-skill']), {
    removals: [{ seq: 0, name: 'a-skill', reason: 'inactive' }],
    missing: [],
  });
  const tombstone = session.append('user/message', buildTombstoneMessage('a-skill', { id: 'tomb' }), {
    surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
    sourceEventSeqs: [0],
  });
  assert.deepEqual(await planForSession(session, ['b-skill']), { removals: [], missing: [] });
  assert.equal(classifyOwnedEvent(tombstone)?.kind, 'tombstone');
});

test('visibleOwned reads the surface in node order and ignores shadowed events', async () => {
  const session = fakeSession();
  addInjection(session, 'a-skill');
  addInjection(session, 'b-skill');
  session.push('user/message', { id: 'u', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } });
  const owned = await visibleOwned(session);
  assert.deepEqual(owned.map((item) => [item.seq, item.kind, item.name]), [
    [0, 'injection', 'a-skill'],
    [1, 'injection', 'b-skill'],
  ]);
});

test('applyRemovals replaces each injection with a single-node tombstone and cites the shadowed seq', async () => {
  const session = fakeSession();
  addInjection(session, 'a-skill');
  addInjection(session, 'b-skill');
  const appended = [];
  const originalAppend = session.append.bind(session);
  session.append = (type, data, opts) => {
    appended.push({ type, data, opts });
    return originalAppend(type, data, opts);
  };
  const applied = await applyRemovals(session, [
    { seq: 0, name: 'a-skill' },
    { seq: 1, name: 'b-skill' },
  ]);
  assert.deepEqual(applied, [
    { seq: 0, name: 'a-skill', replacementSeq: 2 },
    { seq: 1, name: 'b-skill', replacementSeq: 3 },
  ]);
  assert.equal(appended.length, 2);
  for (const [index, item] of appended.entries()) {
    assert.equal(item.type, 'user/message');
    assert.equal(item.opts.surfaceOp.op, 'replace');
    assert.equal(item.opts.surfaceOp.startSeq, index);
    assert.equal(item.opts.surfaceOp.endSeq, index);
    assert.deepEqual(item.opts.sourceEventSeqs, [index]);
    assert.equal(classifyOwnedEvent({ type: 'user/message', data: item.data })?.kind, 'tombstone');
  }
});

test('applyRemovals skips a stale or foreign seq instead of touching it', async () => {
  const session = fakeSession();
  addInjection(session, 'a-skill');
  session.push('user/message', { id: 'u', role: 'user', content: [{ type: 'text', text: 'mine' }], source: { kind: 'user' } });
  const applied = await applyRemovals(session, [
    { seq: 1, name: 'a-skill' }, // foreign node
    { seq: 9, name: 'a-skill' }, // not in the log
    { seq: 0, name: 'other' },   // name mismatch
  ]);
  assert.deepEqual(applied, []);
  assert.equal(session.seq, 2);
});

test('applyRemovals skips an injection replaced after planning', async () => {
  const session = fakeSession();
  addInjection(session, 'a-skill');
  addInjection(session, 'b-skill');
  const plan = await planForSession(session, []);
  assert.deepEqual(plan.removals.map((item) => item.seq), [0, 1]);
  session.append('user/message', {
    id: 'foreign-replacement',
    role: 'user',
    content: [{ type: 'text', text: 'replaced by another plugin' }],
    source: { kind: 'user' },
  }, {
    surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
    sourceEventSeqs: [0],
  });
  const applied = await applyRemovals(session, plan.removals);
  assert.deepEqual(applied, [{ seq: 1, name: 'b-skill', replacementSeq: 3 }]);
  assert.equal(session.seq, 4);
  assert.deepEqual(session.surface.nodes, [2, 3]);
});
