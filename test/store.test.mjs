import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG_DEFAULTS, normalizeConfig } from '../lib/store.mjs';

test('cooldown defaults to following the profile', () => {
  assert.equal(CONFIG_DEFAULTS.cooldownHours, null);
  assert.equal(normalizeConfig({}, CONFIG_DEFAULTS).cooldownHours, null);
});

test('cooldown accepts hours and clamps to 0–720', () => {
  assert.equal(normalizeConfig({ cooldownHours: 6 }, CONFIG_DEFAULTS).cooldownHours, 6);
  assert.equal(normalizeConfig({ cooldownHours: '0.5' }, CONFIG_DEFAULTS).cooldownHours, 0.5);
  assert.equal(normalizeConfig({ cooldownHours: -2 }, CONFIG_DEFAULTS).cooldownHours, 0);
  assert.equal(normalizeConfig({ cooldownHours: 9999 }, CONFIG_DEFAULTS).cooldownHours, 720);
});

test('missing cooldown keeps base value; explicit null follows profile again', () => {
  const base = { ...CONFIG_DEFAULTS, cooldownHours: 12 };
  assert.equal(normalizeConfig({ enabled: false }, base).cooldownHours, 12);
  assert.equal(normalizeConfig({ cooldownHours: null }, base).cooldownHours, null);
});
