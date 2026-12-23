// dsh-skill-dock — reconcile the active surface with the session's enabled set.
//
// Pure planning (`planReconcile`) is separated from the two side effects:
// `applyRemovals` replaces stale injections with short tombstones, and the host
// plugin appends missing injections through `decision.messages` in pre-step.
import { buildTombstoneMessage, classifyOwnedEvent } from './messages.js';

/**
 * Owned injection/tombstone nodes currently visible on the session surface, in
 * model-visible order.
 * @param {{ surface: { nodes: readonly number[] }, eventAt: (seq: number) => object | undefined }} session
 * @returns {Array<{ seq: number, kind: 'injection' | 'tombstone', name: string }>}
 */
export function visibleOwned(session) {
  const owned = [];
  for (const seq of session.surface.nodes) {
    const info = classifyOwnedEvent(session.eventAt(seq));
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
export function planForSession(session, activeNames) {
  return planReconcile(visibleOwned(session), activeNames);
}

/**
 * Replace each removal's visible injection with our tombstone. A single-node
 * replace is the only surface mutation performed here; foreign nodes are never
 * part of the range. Stale entries (node disappeared meanwhile) are skipped.
 * @param {{ eventAt: Function, append: Function }} session
 * @param {Array<{ seq: number, name: string }>} removals
 * @returns {Array<{ seq: number, name: string, replacementSeq: number }>} applied replacements.
 */
export function applyRemovals(session, removals) {
  const applied = [];
  for (const item of removals) {
    const info = classifyOwnedEvent(session.eventAt(item.seq));
    if (info === undefined || info.kind !== 'injection' || info.name !== item.name) continue;
    const replacement = session.append('user/message', buildTombstoneMessage(item.name), {
      surfaceOp: { op: 'replace', startSeq: item.seq, endSeq: item.seq },
      sourceEventSeqs: [item.seq],
    });
    applied.push({ seq: item.seq, name: item.name, replacementSeq: replacement.seq });
  }
  return applied;
}
