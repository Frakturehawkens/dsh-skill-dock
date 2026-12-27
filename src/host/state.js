// dsh-skill-dock — host state: a pure schema plus an atomically persisted store.
//
// A state document is `{ version: 1, sessions: { [sessionId]: skillName[] } }`.
// The array lists skills ENABLED for that session (their full instructions are
// injected into the active context). A missing session means an empty set, so
// a new session starts with every skill off. Damaged input never opens the
// gate: every fallback is the empty state.
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const STATE_VERSION = 1;
export const MAX_SESSIONS = 500;
export const MAX_SKILLS_PER_SESSION = 500;
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/** Resolve the state file under the dsh home. */
export function statePath(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return resolve(home, 'skill-dock', 'state.json');
}

/** A fresh empty state document. */
export function emptyState() {
  return { version: STATE_VERSION, sessions: {} };
}

/**
 * Normalize one stored skill list. Invalid entries are dropped, names are
 * deduplicated and sorted, and the length is capped. A non-array is invalid.
 * @param {unknown} value - raw stored value.
 * @returns {string[] | undefined} clean list, or undefined when the value is not an array.
 */
export function sanitizeSkillList(value) {
  if (!Array.isArray(value)) return undefined;
  const names = [];
  for (const candidate of value) {
    if (typeof candidate !== 'string' || SKILL_NAME.test(candidate) !== true) continue;
    if (names.includes(candidate) === true) continue;
    names.push(candidate);
    if (names.length >= MAX_SKILLS_PER_SESSION) break;
  }
  names.sort();
  return names;
}

/**
 * Normalize a whole persisted document. Damaged session entries are skipped;
 * the result is always a valid, fail-closed state.
 * @param {unknown} raw - parsed JSON value.
 * @returns {{ version: number, sessions: Record<string, string[]> }} clean state.
 */
export function sanitizeState(raw) {
  const state = emptyState();
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) === true) return state;
  const sessions = raw.sessions;
  if (sessions === null || typeof sessions !== 'object' || Array.isArray(sessions) === true) return state;
  for (const [sessionId, value] of Object.entries(sessions)) {
    if (SESSION_ID.test(sessionId) !== true) continue;
    const clean = sanitizeSkillList(value);
    if (clean === undefined || clean.length === 0) continue;
    state.sessions[sessionId] = clean;
  }
  pruneSessions(state);
  return state;
}

/** Drop the oldest sessions (insertion order) beyond the cap. */
export function pruneSessions(state) {
  const keys = Object.keys(state.sessions);
  if (keys.length <= MAX_SESSIONS) return state;
  for (const key of keys.slice(0, keys.length - MAX_SESSIONS)) delete state.sessions[key];
  return state;
}

/** Whether one skill is enabled for a session. */
export function isActive(state, sessionId, name) {
  const list = state.sessions[sessionId];
  return Array.isArray(list) === true && list.includes(name);
}

/** The enabled-name set for a session view. */
export function allowedNames(state, sessionId) {
  const list = state.sessions[sessionId];
  return new Set(Array.isArray(list) === true ? list : []);
}

/**
 * Pure next state after enabling/disabling one skill. The touched session is
 * moved to the end (most recently used) so the session cap evicts old entries.
 * @param {object} state - current state.
 * @param {string} sessionId - valid session id.
 * @param {string} name - valid kebab-case skill name.
 * @param {boolean} enabled - desired presence.
 * @returns {object} next state (a fresh object; never mutates the input).
 */
export function setActive(state, sessionId, name, enabled) {
  if (typeof sessionId !== 'string' || SESSION_ID.test(sessionId) !== true) throw new RangeError('invalid session id');
  if (typeof name !== 'string' || SKILL_NAME.test(name) !== true) throw new RangeError('invalid skill name');
  const current = allowedNames(state, sessionId);
  if (enabled === true) current.add(name);
  else current.delete(name);
  const sessions = { ...state.sessions };
  delete sessions[sessionId];
  if (current.size > 0) sessions[sessionId] = [...current].sort();
  const next = { version: STATE_VERSION, sessions };
  pruneSessions(next);
  return next;
}

/**
 * Remove names that are no longer known from one session. Returns the original
 * state object when nothing changed, so callers can skip persisting.
 * @param {object} state - current state.
 * @param {string} sessionId - session to clean.
 * @param {Iterable<string>} names - names to remove.
 */
export function removeSessionNames(state, sessionId, names) {
  const drop = names instanceof Set ? names : new Set(names);
  const list = state.sessions[sessionId];
  if (Array.isArray(list) !== true) return state;
  const kept = list.filter((name) => drop.has(name) !== true);
  if (kept.length === list.length) return state;
  const sessions = { ...state.sessions };
  delete sessions[sessionId];
  if (kept.length > 0) sessions[sessionId] = kept;
  return { version: STATE_VERSION, sessions };
}

/** JSON document with deterministic key order. */
export function serializeState(state) {
  const sessions = {};
  for (const key of Object.keys(state.sessions).sort()) sessions[key] = [...state.sessions[key]];
  return `${JSON.stringify({ version: STATE_VERSION, sessions }, null, 2)}\n`;
}

/**
 * File-backed state store with serialized mutations and tmp+rename persistence.
 * `state` is the last committed in-memory snapshot, read synchronously by the
 * pre-step gate and by API handlers after `ensureLoaded()`.
 */
export class SkillDockStore {
  #loaded;
  #tail = Promise.resolve();

  /**
   * @param {string} file - absolute state file path.
   * @param {{ warn?: (message: string) => void }} [options] - diagnostics sink.
   */
  constructor(file, options = {}) {
    this.file = file;
    this.warn = typeof options.warn === 'function' ? options.warn : () => {};
    this.state = emptyState();
  }

  /** Read the document once; later calls return the cached promise. */
  async ensureLoaded() {
    if (this.#loaded === undefined) this.#loaded = this.#read();
    await this.#loaded;
    return this.state;
  }

  /** Force a serialized re-read, used by the file watcher for external edits. */
  async reload() {
    await this.ensureLoaded();
    // Run on the same queue as updates so a read can never commit an older
    // disk snapshot after a newer update has already finished.
    return this.#enqueue(async () => {
      await this.#read();
      return this.state;
    });
  }

  async #read() {
    try {
      const raw = await readFile(this.file, 'utf8');
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        this.warn(`skill-dock: state file is not valid JSON; using empty state (${String(error?.message ?? error)})`);
        this.state = emptyState();
        return this.state;
      }
      this.state = sanitizeState(parsed);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.state = emptyState();
      } else {
        this.warn(`skill-dock: cannot read state file; using empty state (${String(error?.message ?? error)})`);
        this.state = emptyState();
      }
    }
    return this.state;
  }

  /**
   * Serialize one read-modify-write. The mutator receives the committed state
   * and returns the next state, or the same object for a no-op. The new state
   * is committed to memory only after the rename succeeded.
   * @param {(state: object) => object} mutator - pure transition.
   */
  async update(mutator) {
    await this.ensureLoaded();
    return this.#enqueue(async () => {
      const next = mutator(this.state);
      if (next === this.state) return this.state;
      await this.#persist(next);
      this.state = next;
      return next;
    });
  }

  /** Append one task to the serialized state queue. */
  #enqueue(run) {
    const result = this.#tail.then(run, run);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async #persist(next) {
    await mkdir(dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    const handle = await open(temporary, 'w');
    try {
      await handle.writeFile(serializeState(next), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporary, this.file);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }
}
