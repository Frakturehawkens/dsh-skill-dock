// dsh-skill-dock — reconcile the active surface with the session's enabled set.
//
// Pure planning (`planReconcile`) is separated from the two side effects:
// `applyRemovals` replaces stale injections with short tombstones, and the host
// plugin appends missing injections through `decision.messages` in pre-step.
import { buildTombstoneMessage, classifyOwnedEvent } from './messages.js';

/**
 * Owned injection/tombstone nodes currently visible on the session surface, in
 * model-visible order.
 * @param {{ seq: number, surface: { nodes: readonly number[] }, readEvents: () => Promise<readonly object[]> }} session
 * @returns {Promise<Array<{ seq: number, kind: 'injection' | 'tombstone', name: string }>>}
 */
export async function visibleOwned(session) {
  const events = await session.readEvents();
  const owned = [];
  for (const seq of session.surface.nodes) {
    const info = classifyOwnedEvent(events[seq]);
    if (info !== undefined) owned.push({ seq, ...info });
  }
  return owned;
}

/**
 * Compute what one reconcile pass must do.
 * - every visible injection of an inactive skill becomes a removal;
 * - duplicate injections of an active skill are reduced to the first one;
 * - every active skill without a visible injection is listed in `missing`.
 * Tombstones are never removed: they are the durable record of an unload.
 * @param {Array<{ seq: number, kind: string, name: string }>} owned - from visibleOwned().
 * @param {Iterable<string>} activeNames - skills that must be loaded now.
 * @returns {{ removals: Array<{ seq: number, name: string, reason: 'inactive' | 'duplicate' }>, missing: string[] }}
 */
export function planReconcile(owned, activeNames) {
  const desired = new Set(activeNames);
  const byName = new Map();
  for (const item of owned) {
    if (item.kind !== 'injection') continue;
    const list = byName.get(item.name) ?? [];
    list.push(item.seq);
    byName.set(item.name, list);
  }
  const removals = [];
  for (const [name, seqs] of byName) {
    if (desired.has(name) !== true) {
      for (const seq of seqs) removals.push({ seq, name, reason: 'inactive' });
      continue;
    }
    for (let index = 1; index < seqs.length; index += 1) {
      removals.push({ seq: seqs[index], name, reason: 'duplicate' });
    }
  }
  const missing = [...desired].filter((name) => byName.has(name) !== true).sort();
  return { removals, missing };
}

/** planReconcile against the live session surface. */
export async function planForSession(session, activeNames) {
  return planReconcile(await visibleOwned(session), activeNames);
}

/**
 * Replace each removal's visible injection with our tombstone. A single-node
 * replace is the only surface mutation performed here; foreign nodes are never
 * part of the range. Stale entries (node disappeared meanwhile) are skipped.
 * @param {{ seq: number, readEvents: Function, append: Function }} session
 * @param {Array<{ seq: number, name: string }>} removals
 * @returns {Promise<Array<{ seq: number, name: string, replacementSeq: number }>>} applied replacements.
 */
export async function applyRemovals(session, removals) {
  const events = await session.readEvents();
  const applied = [];
  for (const item of removals) {
    const info = classifyOwnedEvent(events[item.seq]);
    if (info === undefined || info.kind !== 'injection' || info.name !== item.name) continue;
    if (session.surface.nodes.includes(item.seq) !== true) continue;
    const replacement = session.append('user/message', buildTombstoneMessage(item.name), {
      surfaceOp: { op: 'replace', startSeq: item.seq, endSeq: item.seq },
      sourceEventSeqs: [item.seq],
    });
    applied.push({ seq: item.seq, name: item.name, replacementSeq: replacement.seq });
  }
  return applied;
}
