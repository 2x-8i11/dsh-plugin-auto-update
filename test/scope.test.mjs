import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG_DEFAULTS, normalizeConfig, readConfigFile, writeConfigFile } from '../lib/store.mjs';

const defaultScope = {
  mode: 'all',
  includeEnabled: false,
  excludeEnabled: false,
  include: [],
  exclude: [],
};
const bundles = ['a', 'b', 'c', 'd', 'e', 'f'].map((shortName, index) => ({
  name: `@example/${shortName}`,
  enabled: index < 3,
}));
const lists = { include: ['@example/c', '@example/e'], exclude: ['@example/b', '@example/f'] };

function assertScope(evaluateScope, candidates, scope, decisions) {
  const expected = candidates.map(({ name }, index) => {
    const [included, reason] = decisions[index];
    return { name, included, reason };
  });
  const byName = (left, right) => left.name.localeCompare(right.name);
  assert.deepEqual([...evaluateScope(candidates, scope)].sort(byName), expected.sort(byName));
}

async function configFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-update-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'config.json');
}

const all = [true, 'all'];
const enabled = [true, 'enabled'];
const disabled = [false, 'disabled'];
const allowlisted = [true, 'allowlist'];
const notAllowlisted = [false, 'not-allowlisted'];
const blocklisted = [false, 'blocklist'];
const unknown = [false, 'unknown-state'];

for (const [mode, includeEnabled, excludeEnabled, decisions] of [
  ['all', true, true, [all, all, all, all, all, all]],
  ['enabled', false, false, [enabled, enabled, enabled, disabled, disabled, disabled]],
  ['enabled', true, false, [enabled, enabled, allowlisted, disabled, allowlisted, disabled]],
  ['enabled', false, true, [enabled, blocklisted, enabled, disabled, disabled, blocklisted]],
  ['enabled', true, true, [enabled, blocklisted, allowlisted, disabled, allowlisted, blocklisted]],
  ['allowlist', false, true, [notAllowlisted, notAllowlisted, allowlisted, notAllowlisted, allowlisted, notAllowlisted]],
  ['blocklist', true, false, [all, blocklisted, all, all, all, blocklisted]],
]) {
  test(`T01 ${mode}, include=${includeEnabled}, exclude=${excludeEnabled}`, async () => {
    const { evaluateScope } = await import('../lib/scope.mjs');
    assertScope(evaluateScope, bundles, { ...lists, mode, includeEnabled, excludeEnabled }, decisions);
  });
}

for (const [mode, decisions] of [
  ['all', [all, all]],
  ['enabled', [enabled, disabled]],
  ['allowlist', [notAllowlisted, notAllowlisted]],
  ['blocklist', [all, all]],
]) {
  test(`T02 ${mode} with empty lists and newly installed unlisted plugins`, async () => {
    const { evaluateScope } = await import('../lib/scope.mjs');
    const scope = { ...defaultScope, mode, includeEnabled: true, excludeEnabled: true };
    assertScope(evaluateScope, [bundles[0], bundles[3]], scope, decisions);
    const newlyInstalled = [
      { name: '@example/new-enabled', enabled: true },
      { name: '@example/new-disabled', enabled: false },
    ];
    assertScope(evaluateScope, newlyInstalled, { ...scope, ...lists }, decisions);
  });
}

test('T02 new config defaults to all with empty lists', () => {
  assert.deepEqual(normalizeConfig({}, CONFIG_DEFAULTS).updateScope, defaultScope);
});

const following = { ...lists, mode: 'enabled', includeEnabled: true, excludeEnabled: true };
const unknownAllowed = { name: '@example/e' };
const unknownBlocked = { name: '@example/b' };

for (const [label, candidates, decisions] of [
  ['unknown despite an active allowlist match', [unknownAllowed], [unknown]],
  ['mixed known and unknown states',
    [bundles[0], unknownAllowed, unknownBlocked, { name: '@example/unlisted' }, bundles[2], bundles[5]],
    [enabled, unknown, unknown, unknown, allowlisted, blocklisted]],
]) {
  test(`T03 ${label}`, async () => {
    const { evaluateScope } = await import('../lib/scope.mjs');
    assertScope(evaluateScope, candidates, following, decisions);
  });
}

test('T04 legacy config defaults to all with empty lists', async (t) => {
  const path = await configFixture(t);
  await writeFile(path, JSON.stringify({ mode: 'daily', dailyAt: '08:00' }), 'utf8');
  assert.deepEqual((await readConfigFile(path))?.updateScope, defaultScope);
});

for (const [mode, includeEnabled, excludeEnabled] of [
  ['all', true, false],
  ['allowlist', false, true],
  ['blocklist', true, true],
]) {
  test(`T04 switching through ${mode} preserves following preferences and lists`, () => {
    const updateScope = { ...following, includeEnabled, excludeEnabled };
    const base = { ...CONFIG_DEFAULTS, updateScope };
    const switched = normalizeConfig({ updateScope: { mode } }, base);
    const restored = normalizeConfig({ updateScope: { mode: 'enabled' } }, switched);
    assert.deepEqual(
      [switched.updateScope, restored.updateScope],
      [{ ...updateScope, mode }, updateScope],
    );
  });
}

test('T04 both lists and preferences survive a config file round trip', async (t) => {
  const path = await configFixture(t);
  await writeConfigFile(path, { ...CONFIG_DEFAULTS, updateScope: following });
  assert.deepEqual((await readConfigFile(path))?.updateScope, following);
});

for (const [label, updateScope] of [
  ['null scope', null],
  ['unknown mode', { ...defaultScope, mode: 'invalid' }],
  ['invalid list', { ...following, include: '@example/c' }],
]) {
  test(`T04 normalization rejects ${label}`, () => {
    assert.throws(() => normalizeConfig({ updateScope }, CONFIG_DEFAULTS), Error);
  });
}

test('T04 reading an existing malformed scope rejects the file', async (t) => {
  const path = await configFixture(t);
  await writeFile(path, JSON.stringify({ updateScope: { ...defaultScope, mode: 'invalid' } }), 'utf8');
  await assert.rejects(() => readConfigFile(path), error => (
    error instanceof Error && !('syscall' in error) && /updateScope|更新范围/.test(error.message)
  ));
});

const isScopeValidationError = (error) => (
  error instanceof Error && !('syscall' in error) && /updateScope|更新范围/.test(error.message)
);

for (const [label, updateScope] of [
  ['empty object', {}],
  ['lists without mode', { include: ['@example/a'] }],
  ['allowlist without include', { mode: 'allowlist' }],
  ['blocklist without exclude', { mode: 'blocklist' }],
  ['enabled with active includeEnabled but missing include', { mode: 'enabled', includeEnabled: true }],
  ['enabled with active excludeEnabled but missing exclude', { mode: 'enabled', excludeEnabled: true }],
]) {
  test(`T04 reading incomplete persisted scope rejects: ${label}`, async (t) => {
    const path = await configFixture(t);
    await writeFile(path, JSON.stringify({ updateScope }), 'utf8');
    await assert.rejects(() => readConfigFile(path), isScopeValidationError);
  });
}

test('T04 writing incomplete scope rejects without overwriting valid config', async (t) => {
  const path = await configFixture(t);
  const valid = { ...CONFIG_DEFAULTS, updateScope: following };
  await writeConfigFile(path, valid);
  await assert.rejects(
    () => writeConfigFile(path, { updateScope: { include: ['@example/a'] } }),
    isScopeValidationError,
  );
  assert.deepEqual((await readConfigFile(path))?.updateScope, following);
});

for (const [label, updateScope, expected] of [
  ['explicit empty blocklist', { mode: 'blocklist', exclude: [] }, { ...defaultScope, mode: 'blocklist' }],
  ['explicit empty allowlist', { mode: 'allowlist', include: [] }, { ...defaultScope, mode: 'allowlist' }],
  ['enabled with explicit empty active allowlist', { mode: 'enabled', includeEnabled: true, include: [] },
    { ...defaultScope, mode: 'enabled', includeEnabled: true }],
  ['enabled with explicit empty active blocklist', { mode: 'enabled', excludeEnabled: true, exclude: [] },
    { ...defaultScope, mode: 'enabled', excludeEnabled: true }],
  ['all mode omitting optional lists', { mode: 'all' }, defaultScope],
]) {
  test(`T04 reading complete persisted scope with empty or optional lists: ${label}`, async (t) => {
    const path = await configFixture(t);
    await writeFile(path, JSON.stringify({ updateScope }), 'utf8');
    assert.deepEqual((await readConfigFile(path))?.updateScope, expected);
  });
}

test('T04 partial update with valid base keeps existing scope fields', () => {
  const base = { ...CONFIG_DEFAULTS, updateScope: following };
  const updated = normalizeConfig({ updateScope: { includeEnabled: false } }, base);
  assert.deepEqual(updated.updateScope, { ...following, includeEnabled: false });
});

for (const [includeEnabled, excludeEnabled] of [[true, true], [true, false], [false, false]]) {
  test(`T05 conflicting lists are rejected with include=${includeEnabled}, exclude=${excludeEnabled}`, () => {
    const bothLists = ['@example/shared'];
    const updateScope = { ...following, includeEnabled, excludeEnabled, include: bothLists, exclude: bothLists };
    assert.throws(() => normalizeConfig({ updateScope }, CONFIG_DEFAULTS), Error);
  });
}

const reinstalledScope = { ...following, include: ['@example/e'], exclude: ['@example/b'] };

test('T05 both uninstalled names survive saving and reading config', async (t) => {
  const path = await configFixture(t);
  await writeConfigFile(path, { ...CONFIG_DEFAULTS, updateScope: reinstalledScope });
  const saved = await readConfigFile(path);
  await writeConfigFile(path, saved);
  assert.deepEqual((await readConfigFile(path))?.updateScope, reinstalledScope);
});

test('T05 reinstalling the same full names restores both list decisions', async () => {
  const { evaluateScope } = await import('../lib/scope.mjs');
  assertScope(evaluateScope, [bundles[0]], reinstalledScope, [enabled]);
  assertScope(evaluateScope, [bundles[0], bundles[4], bundles[1]], reinstalledScope,
    [enabled, allowlisted, blocklisted]);
});

const sameShortName = { ...following, include: ['@one/shared'], exclude: ['@two/shared'] };

test('T05 different scopes with the same short name can occupy opposite lists', () => {
  assert.deepEqual(normalizeConfig({ updateScope: sameShortName }, CONFIG_DEFAULTS).updateScope, sameShortName);
});

test('T05 list matching uses the full package name', async () => {
  const { evaluateScope } = await import('../lib/scope.mjs');
  const candidates = [
    { name: '@one/shared', enabled: false },
    { name: '@two/shared', enabled: true },
    { name: '@three/shared', enabled: true },
  ];
  assertScope(evaluateScope, candidates, sameShortName, [allowlisted, blocklisted, enabled]);
});

test('T05 valid package names are accepted in both lists', () => {
  const validNames = [
    'plugin-example',
    'plugin.example',
    'plugin_example',
    '@author/plugin-example',
    '@aaayeaaa-p1ws/dsh-plugin-auto-update',
    '@deepseek-ai/dsh-market',
  ];
  const withInclude = normalizeConfig({ updateScope: { ...defaultScope, include: validNames } }, CONFIG_DEFAULTS);
  const withExclude = normalizeConfig({ updateScope: { ...defaultScope, exclude: validNames } }, CONFIG_DEFAULTS);
  assert.deepEqual(withInclude.updateScope.include, validNames);
  assert.deepEqual(withExclude.updateScope.exclude, validNames);
});

test('T05 invalid package name entries are rejected in both lists', () => {
  const invalidNames = [
    '',
    '   ',
    'plugin example',
    'plugin-example@1.0.0',
    '@author/plugin-example@1.0.0',
    '@author/',
    '@author',
    'a/b/c',
    'https://example.com/plugin',
    'file:../plugin',
    '../plugin',
    123,
  ];
  for (const field of ['include', 'exclude']) {
    for (const invalid of invalidNames) {
      assert.throws(
        () => normalizeConfig({ updateScope: { ...defaultScope, [field]: [invalid] } }, CONFIG_DEFAULTS),
        isScopeValidationError,
        `expected ${field} to reject ${JSON.stringify(invalid)}`,
      );
    }
  }
});

test('T05 reading persisted blocklist with versioned package spec rejects the file', async (t) => {
  const path = await configFixture(t);
  await writeFile(path, JSON.stringify({
    updateScope: { mode: 'blocklist', exclude: ['@example/b@1.0.0'] },
  }), 'utf8');
  await assert.rejects(() => readConfigFile(path), isScopeValidationError);
});
