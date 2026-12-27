import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MARKER_PREFIX,
  buildInjectionMessage,
  buildTombstoneMessage,
  classifyOwnedEvent,
  injectionMarker,
  isSkillName,
  locatedResourceBase,
  renderSkillContent,
  tombstoneMarker,
} from '../src/host/messages.js';

const skill = {
  name: 'demo-skill',
  provider: 'filesystem',
  resourceBase: { kind: 'directory', path: 'C:\\skills\\demo-skill' },
  content: '# Demo\n\nFollow these steps.',
};

test('renderSkillContent matches the official /name shape', () => {
  const text = renderSkillContent(skill);
  assert.equal(text, [
    '<skill_content name="demo-skill">',
    '<skill_resources>',
    'Base directory for this skill: C:\\skills\\demo-skill',
    'Resolve relative paths mentioned by this skill against the base directory before using them. Load referenced resources only as needed.',
    '</skill_resources>',
    '',
    '<skill_instructions>',
    '# Demo\n\nFollow these steps.',
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n'));
  assert.equal(renderSkillContent({ ...skill, resourceBase: undefined }).includes('Resources for this skill are managed by provider "filesystem".'), true);
  const url = renderSkillContent({ ...skill, resourceBase: { kind: 'url', url: 'https://example.test/s' } });
  assert.equal(url.includes('Base URL for this skill: https://example.test/s'), true);
  const opaque = renderSkillContent({ ...skill, resourceBase: { kind: 'opaque', description: 'virtual skills' } });
  assert.equal(opaque.includes('Resources for this skill: virtual skills'), true);
  const hosted = renderSkillContent({ ...skill, resourceBase: { kind: 'directory', path: '/srv/s', host: 'box' } });
  assert.equal(hosted.includes('Base directory for this skill: /srv/s on host "box"'), true);
  assert.throws(() => renderSkillContent({ ...skill, resourceBase: { kind: 'weird' } }), /unsupported/);
});

test('renderSkillContent escapes attribute values', () => {
  const text = renderSkillContent({ ...skill, name: 'a&b"<c' });
  assert.equal(text.startsWith('<skill_content name="a&amp;b&quot;&lt;c">'), true);
});

test('locatedResourceBase follows the official execHostPolicy host rule', () => {
  const policy = { localAlias: 'local' };
  assert.equal(locatedResourceBase(undefined, undefined, undefined), undefined);
  assert.deepEqual(locatedResourceBase({ kind: 'directory', path: '/a', host: 'h' }, { switchable: false }, policy), { kind: 'directory', path: '/a' });
  assert.deepEqual(locatedResourceBase({ kind: 'directory', path: '/a' }, { switchable: true }, policy), { kind: 'directory', path: '/a', host: 'local' });
  assert.deepEqual(locatedResourceBase({ kind: 'directory', path: '/a', host: 'h' }, { switchable: true }, policy), { kind: 'directory', path: '/a', host: 'h' });
  assert.deepEqual(locatedResourceBase({ kind: 'directory', path: '/a' }, { switchable: true }, undefined), { kind: 'directory', path: '/a' });
  assert.deepEqual(locatedResourceBase({ kind: 'directory', path: '/a' }, undefined, policy), { kind: 'directory', path: '/a' });
  assert.deepEqual(locatedResourceBase({ kind: 'url', url: 'u' }, { switchable: true }, policy), { kind: 'url', url: 'u' });
});

test('injection message carries marker, full content and skill-invocation source', () => {
  const message = buildInjectionMessage(skill, { id: 'id-1' });
  assert.equal(message.id, 'id-1');
  assert.equal(message.role, 'user');
  assert.equal(message.source.kind, 'skill-invocation');
  assert.equal(message.source.name, 'demo-skill');
  assert.equal(message.source.form, 'instructions');
  const text = message.content[0].text;
  assert.equal(text.startsWith(`${injectionMarker('demo-skill')}\n<skill_content name="demo-skill">`), true);
  assert.equal(text.endsWith('</skill_content>'), true);
  assert.equal(text.includes(skill.content), true);
  const event = { type: 'user/message', data: message };
  assert.deepEqual(classifyOwnedEvent(event), { kind: 'injection', name: 'demo-skill' });
});

test('tombstone replaces content with a short marker message', () => {
  const message = buildTombstoneMessage('demo-skill', { id: 'id-2' });
  assert.equal(message.id, 'id-2');
  assert.equal(message.source.kind, 'skill-dock-unloaded');
  assert.equal(message.source.name, 'demo-skill');
  const text = message.content[0].text;
  assert.equal(text.startsWith(`${tombstoneMarker('demo-skill')}\n`), true);
  assert.equal(text.includes('<skill_content'), false);
  assert.equal(text.includes('unloaded'), true);
  const event = { type: 'user/message', data: message };
  assert.deepEqual(classifyOwnedEvent(event), { kind: 'tombstone', name: 'demo-skill' });
});

test('classifyOwnedEvent never claims foreign messages', () => {
  const message = buildInjectionMessage(skill, { id: 'id-3' });
  const text = message.content[0].text;
  // A user who types the marker verbatim.
  assert.equal(classifyOwnedEvent({ type: 'user/message', data: { ...message, source: { kind: 'user' } } }), undefined);
  // A native /name injection with the same source but no marker.
  assert.equal(classifyOwnedEvent({
    type: 'user/message',
    data: { ...message, content: [{ type: 'text', text: '<skill_content name="demo-skill">...</skill_content>' }] },
  }), undefined);
  // A marker whose name disagrees with source.name.
  assert.equal(classifyOwnedEvent({
    type: 'user/message',
    data: { ...message, source: { kind: 'skill-invocation', name: 'other', form: 'instructions' } },
  }), undefined);
  // A tombstone text with injection source.
  assert.equal(classifyOwnedEvent({
    type: 'user/message',
    data: { ...message, content: [{ type: 'text', text: `${tombstoneMarker('demo-skill')}\nbye` }] },
  }), undefined);
  // Non-user events and malformed data.
  assert.equal(classifyOwnedEvent({ type: 'tool/result', data: { message } }), undefined);
  assert.equal(classifyOwnedEvent({ type: 'user/message', data: { ...message, content: [] } }), undefined);
  assert.equal(classifyOwnedEvent(undefined), undefined);
  // A skill literally named "unloaded" is still an injection, not a tombstone.
  const named = buildInjectionMessage({ ...skill, name: 'unloaded' }, { id: 'id-4' });
  assert.deepEqual(classifyOwnedEvent({ type: 'user/message', data: named }), { kind: 'injection', name: 'unloaded' });
});

test('markers share the documented prefix and names are kebab-case', () => {
  assert.equal(injectionMarker('a').startsWith(MARKER_PREFIX), true);
  assert.equal(tombstoneMarker('a').startsWith(MARKER_PREFIX), true);
  assert.equal(isSkillName('a-b-1'), true);
  assert.equal(isSkillName('a--b'), false);
  assert.equal(isSkillName('A'), false);
  assert.equal(isSkillName(42), false);
});
