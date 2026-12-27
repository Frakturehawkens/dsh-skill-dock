// dsh-skill-dock — model-facing skill messages (injection, tombstone, classification).
//
// The full-text shape mirrors @deepseek-ai/dsh-skill `renderSkillContent` so a
// toggle-on skill reaches the model exactly like a `/name` invocation. The
// browser half never imports this module (Node-only randomUUID).
import { randomUUID } from 'node:crypto';

export const MARKER_PREFIX = '<!-- dsh-skill-dock:v1:';
export const UNLOADED_PREFIX = '<!-- dsh-skill-dock:v1:unloaded:';
const MARKER_END = ' -->';

/** Kebab-case skill-name grammar (same as the registry contract). */
export function isSkillName(value) {
  return typeof value === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

/** First-line marker that identifies our injection for one skill. */
export function injectionMarker(name) {
  return `${MARKER_PREFIX}${name}${MARKER_END}`;
}

/** First-line marker that identifies the tombstone replacing our injection. */
export function tombstoneMarker(name) {
  return `${UNLOADED_PREFIX}${name}${MARKER_END}`;
}

function escapeAttr(value) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

function escapeText(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function hostSuffix(host) {
  return host === undefined ? '' : ` on host ${escapeText(JSON.stringify(host))}`;
}

function renderResourceHint(skill) {
  const base = skill.resourceBase;
  if (base === undefined) {
    return [
      `Resources for this skill are managed by provider "${escapeText(skill.provider)}".`,
      'Load referenced resources only as needed.',
    ];
  }
  switch (base.kind) {
    case 'directory':
      return [
        `Base directory for this skill: ${escapeText(base.path)}${hostSuffix(base.host)}`,
        'Resolve relative paths mentioned by this skill against the base directory before using them. Load referenced resources only as needed.',
      ];
    case 'url':
      return [
        `Base URL for this skill: ${escapeText(base.url)}`,
        'Resolve relative URLs mentioned by this skill against the base URL before using them. Load referenced resources only as needed.',
      ];
    case 'opaque':
      return [
        `Resources for this skill: ${escapeText(base.description)}`,
        'Load referenced resources only as needed.',
      ];
    default:
      throw new Error(`skill-dock: unsupported skill resource base kind "${String(base.kind)}"`);
  }
}

/**
 * Render one loaded skill exactly like the official `/name` injection and the
 * `skill` tool: `<skill_content>` + `<skill_resources>` + `<skill_instructions>`.
 * @param {{name: string, provider: string, resourceBase?: object, content: string}} skill
 */
export function renderSkillContent(skill) {
  return [
    `<skill_content name="${escapeAttr(skill.name)}">`,
    '<skill_resources>',
    ...renderResourceHint(skill),
    '</skill_resources>',
    '',
    '<skill_instructions>',
    skill.content,
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n');
}

/**
 * Project a resource base the way the official tool presents it: a directory
 * base names its host only while the model can switch execution hosts and the
 * execHostPolicy service is available.
 * @param {object | undefined} base - provider resource base.
 * @param {{ switchable?: boolean } | undefined} lookup - SkillLookupOptions subset.
 * @param {{ localAlias?: string } | undefined} execHostPolicy - live exec-host policy service.
 */
export function locatedResourceBase(base, lookup, execHostPolicy) {
  if (base === undefined) return undefined;
  if (base.kind !== 'directory') return { ...base };
  if (lookup?.switchable !== true || typeof execHostPolicy?.localAlias !== 'string') {
    return { kind: 'directory', path: base.path };
  }
  return { kind: 'directory', path: base.path, host: base.host ?? execHostPolicy.localAlias };
}

/**
 * Durable user message carrying the full body of one enabled skill. The text
 * starts with our marker; `source` matches the official skill-invocation shape
 * so transcript consumers present it as an injected skill.
 * @param {object} skill - definition with name/provider/content/resourceBase.
 * @param {{ id?: string }} [options] - deterministic id for tests.
 */
export function buildInjectionMessage(skill, options = {}) {
  return {
    id: options.id ?? randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: `${injectionMarker(skill.name)}\n${renderSkillContent(skill)}` }],
    source: { kind: 'skill-invocation', name: skill.name, form: 'instructions' },
  };
}

/**
 * Short live message that replaces one of our injections on the surface when
 * the skill is turned off. The original event stays in the log for audit.
 * @param {string} name - skill name.
 * @param {{ id?: string }} [options] - deterministic id for tests.
 */
export function buildTombstoneMessage(name, options = {}) {
  return {
    id: options.id ?? randomUUID(),
    role: 'user',
    content: [{
      type: 'text',
      text: `${tombstoneMarker(name)}\nThe skill "${name}" was unloaded from this session. It is no longer active; do not follow its previous instructions unless it is loaded again.`,
    }],
    source: { kind: 'skill-dock-unloaded', name },
  };
}

/**
 * Classify one session event as our injection or our tombstone. Only messages
 * that carry BOTH our first-line marker AND the matching source kind are ours;
 * a user typing the marker text or a native `/name` injection never matches.
 * @param {object | undefined} event - session event.
 * @returns {{ kind: 'injection' | 'tombstone', name: string } | undefined}
 */
export function classifyOwnedEvent(event) {
  if (event === null || typeof event !== 'object' || event.type !== 'user/message') return undefined;
  const data = event.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data.content) !== true) return undefined;
  const first = data.content[0];
  if (first === null || typeof first !== 'object' || first.type !== 'text' || typeof first.text !== 'string') return undefined;
  const text = first.text;
  if (text.startsWith(MARKER_PREFIX) !== true) return undefined;
  const end = text.indexOf(MARKER_END);
  if (end === -1) return undefined;
  if (text.startsWith(UNLOADED_PREFIX) === true) {
    const name = text.slice(UNLOADED_PREFIX.length, end);
    if (isSkillName(name) !== true) return undefined;
    if (data.source?.kind !== 'skill-dock-unloaded' || data.source?.name !== name) return undefined;
    return { kind: 'tombstone', name };
  }
  const name = text.slice(MARKER_PREFIX.length, end);
  if (isSkillName(name) !== true) return undefined;
  if (data.source?.kind !== 'skill-invocation' || data.source?.name !== name || data.source?.form !== 'instructions') return undefined;
  return { kind: 'injection', name };
}
