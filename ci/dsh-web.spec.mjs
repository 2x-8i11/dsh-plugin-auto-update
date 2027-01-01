import { test, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  FIXTURE_PACKAGES,
  INITIAL_ALLOWLIST_CONFIG,
  assertHostedCiRunner,
  createFixtureRegistry,
} from './fixture-registry.mjs';
import {
  PINNED_DSH_VERSION,
  PRODUCT_PKG_NAME,
  redactSecrets,
  reinstallFixturePlugin,
  startDshWeb,
  uninstallFixturePlugin,
} from './dsh-web.mjs';

test.use({
  browserName: 'chromium',
  headless: true,
  locale: 'zh-CN',
  viewport: { width: 1440, height: 900 },
  ...(process.env.UI4B_CHROMIUM_PATH
    ? { launchOptions: { executablePath: process.env.UI4B_CHROMIUM_PATH } }
    : {}),
});

const CARD_TITLES = ['检查时机', '更新范围', '行为', '操作', '更新日志'];

const NAV_PHASE = Object.freeze({
  HOST_NOT_READY: 'host-not-ready',
  SETTINGS_NOT_OPENED: 'settings-not-opened',
  PLUGIN_ENTRY_MISSING: 'plugin-entry-missing',
  PANEL_NOT_MOUNTED: 'panel-not-mounted',
});

const ONBOARDING_DIALOGS = '[role="dialog"]:not([data-shortcut-modal="settings"])';
const SETTINGS_DIALOG = '[role="dialog"][data-shortcut-modal="settings"]';

const RE_SETTINGS = /^(设置|Settings)$/i;
const RE_SETTINGS_MENU = /^(设置|Settings)(?:\s|$)/i;
const RE_ACCOUNT_MENU = /^(账号菜单|Account menu)$/i;
const RE_CONTINUE = /^(继续|Continue)$/i;
const RE_CLOSE = /^(关闭|Close)$/i;
const RE_CONFIG_LATER = /^(稍后配置|Configure later)$/i;
const RE_PLUGIN_ENTRY = /^(插件自动更新|Plugin auto update)$/i;
const RE_GENERAL_NAV = /^(通用|General|外观|Appearance)$/i;

const SCREENSHOT_FILES = Object.freeze([
  'B-S01-settings-scope.png',
  'B-S02-enabled-preview.png',
  'B-S03-list-conflict.png',
  'B-S04-save-confirm.png',
  'B-S05-narrow-viewport.png',
]);

const PKG_BY_LETTER = Object.freeze({
  A: '@dsh-ci-fixture/plugin-a',
  B: '@dsh-ci-fixture/plugin-b',
  C: '@dsh-ci-fixture/plugin-c',
  D: '@dsh-ci-fixture/plugin-d',
  E: '@dsh-ci-fixture/plugin-e',
  F: '@dsh-ci-fixture/plugin-f',
});
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

const REASON_LABEL = Object.freeze({
  all: '全部插件模式',
  'blocklist-all': '未被黑名单排除',
  enabled: '已在 DSH 中启用',
  disabled: '已在 DSH 中停用',
  allowlist: '位于白名单',
  'not-allowlisted': '不在白名单中',
  blocklist: '位于黑名单',
  'unknown-state': '无法确定启用状态，已跳过',
});

// Hardcoded 7-combination expectation matrix (never computed from product code).
const SCOPE_MATRIX = Object.freeze([
  {
    id: 'all',
    mode: 'all',
    includeEnabled: false,
    excludeEnabled: false,
    expectedLetters: 'ABCDEF',
    reasons: ['all', 'all', 'all', 'all', 'all', 'all'],
    includeSwitch: { checked: false, locked: true },
    excludeSwitch: { checked: false, locked: true },
  },
  {
    id: 'enabled-none',
    mode: 'enabled',
    includeEnabled: false,
    excludeEnabled: false,
    expectedLetters: 'ABC',
    reasons: ['enabled', 'enabled', 'enabled', 'disabled', 'disabled', 'disabled'],
    includeSwitch: { checked: false, locked: false },
    excludeSwitch: { checked: false, locked: false },
  },
  {
    id: 'enabled-include',
    mode: 'enabled',
    includeEnabled: true,
    excludeEnabled: false,
    expectedLetters: 'ABCE',
    reasons: ['enabled', 'enabled', 'allowlist', 'disabled', 'allowlist', 'disabled'],
    includeSwitch: { checked: true, locked: false },
    excludeSwitch: { checked: false, locked: false },
  },
  {
    id: 'enabled-exclude',
    mode: 'enabled',
    includeEnabled: false,
    excludeEnabled: true,
    expectedLetters: 'AC',
    reasons: ['enabled', 'blocklist', 'enabled', 'disabled', 'disabled', 'blocklist'],
    includeSwitch: { checked: false, locked: false },
    excludeSwitch: { checked: true, locked: false },
  },
  {
    id: 'enabled-both',
    mode: 'enabled',
    includeEnabled: true,
    excludeEnabled: true,
    expectedLetters: 'ACE',
    reasons: ['enabled', 'blocklist', 'allowlist', 'disabled', 'allowlist', 'blocklist'],
    includeSwitch: { checked: true, locked: false },
    excludeSwitch: { checked: true, locked: false },
  },
  {
    id: 'allowlist',
    mode: 'allowlist',
    includeEnabled: true,
    excludeEnabled: true,
    expectedLetters: 'CE',
    reasons: ['not-allowlisted', 'not-allowlisted', 'allowlist', 'not-allowlisted', 'allowlist', 'not-allowlisted'],
    includeSwitch: { checked: true, locked: true },
    excludeSwitch: { checked: false, locked: true },
  },
  {
    id: 'blocklist',
    mode: 'blocklist',
    includeEnabled: true,
    excludeEnabled: true,
    expectedLetters: 'ACDE',
    reasons: ['all', 'blocklist', 'all', 'all', 'all', 'blocklist'],
    includeSwitch: { checked: false, locked: true },
    excludeSwitch: { checked: true, locked: true },
  },
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const escapeRe = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lettersToSortedNames = (letters) => Array.from(letters, (ch) => PKG_BY_LETTER[ch]).sort();

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(label)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function firstVisible(locator) {
  const count = await locator.count().catch(() => 0);
  for (let i = 0; i < count; i += 1) {
    const item = locator.nth(i);
    if (await item.isVisible().catch(() => false)) return item;
  }
  return null;
}

async function waitForCondition(check, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    let result = null;
    try {
      result = await check();
    } catch {
      result = null;
    }
    if (result) return result;
    if (Date.now() >= deadline) return null;
    await sleep(intervalMs);
  }
}

async function waitForVisible(locator, timeoutMs) {
  return waitForCondition(() => firstVisible(locator), timeoutMs, 200);
}

async function waitForVisibleIn(container, role, name, timeoutMs) {
  return waitForCondition(
    () => firstVisible(container.getByRole(role, { name })),
    timeoutMs,
    200,
  );
}

async function waitForVisibleMenuItem(page, name, timeoutMs) {
  return waitForCondition(async () => {
    const menus = page.getByRole('menu');
    const menuCount = await menus.count().catch(() => 0);
    for (let i = 0; i < menuCount; i += 1) {
      const menu = menus.nth(i);
      if (!(await menu.isVisible().catch(() => false))) continue;
      const item = await firstVisible(menu.getByRole('menuitem', { name }));
      if (item) return item;
    }
    return null;
  }, timeoutMs, 200);
}

async function findVisibleOnboardingAction(page) {
  const dialogs = page.locator(ONBOARDING_DIALOGS);
  const count = await dialogs.count().catch(() => 0);
  let dialog = null;
  for (let i = count - 1; i >= 0; i -= 1) {
    const candidate = dialogs.nth(i);
    if (await candidate.isVisible().catch(() => false)) {
      dialog = candidate;
      break;
    }
  }
  if (!dialog) return null;
  const candidates = [
    ['button', RE_CONTINUE],
    ['button', RE_CLOSE],
    ['button', RE_CONFIG_LATER],
    ['menuitem', RE_CONFIG_LATER],
  ];
  for (const [role, name] of candidates) {
    const matches = dialog.getByRole(role, { name });
    const matchCount = await matches.count().catch(() => 0);
    for (let i = 0; i < matchCount; i += 1) {
      const item = matches.nth(i);
      if ((await item.isVisible().catch(() => false)) && (await item.isEnabled().catch(() => false))) {
        return item;
      }
    }
  }
  return null;
}

async function readRootInert(page) {
  return page.evaluate(() => {
    const root = document.getElementById('root');
    return root ? root.inert === true : null;
  });
}

function sanitizeDiagnosticText(value, redact, maxLength = 500) {
  let text;
  try {
    text = redact(value instanceof Error ? value.message : String(value ?? ''));
  } catch {
    text = '[unredactable]';
  }
  return String(text)
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url-omitted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

async function collectNavigationDomSnapshot(page) {
  return page.evaluate(() => {
    const isVisible = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const style = window.getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const settingsDialogs = Array.from(document.querySelectorAll('[role="dialog"][data-shortcut-modal="settings"]'));
    const settings = settingsDialogs.find(isVisible) || null;
    const onboardingVisible = Array.from(document.querySelectorAll('[role="dialog"]')).some(
      (el) => el.getAttribute('data-shortcut-modal') !== 'settings' && isVisible(el),
    );
    const root = document.getElementById('root');
    const navItems = [];
    const menuItems = [];
    if (settings) {
      const navRoots = Array.from(settings.querySelectorAll('nav, [role="navigation"]'));
      const scopes = navRoots.length > 0 ? navRoots : [settings];
      const selector = 'button, a[href], [role="button"], [role="menuitem"], [role="tab"], [role="link"], [role="option"]';
      const seen = new Set();
      outer: for (const scope of scopes) {
        for (const el of scope.querySelectorAll(selector)) {
          if (seen.has(el) || !isVisible(el)) continue;
          seen.add(el);
          const roleAttr = el.getAttribute('role');
          const role = roleAttr
            || (el.tagName === 'BUTTON' ? 'button' : el.tagName === 'A' ? 'link' : el.tagName.toLowerCase());
          const rawName = el.getAttribute('aria-label')
            || el.innerText
            || el.textContent
            || el.getAttribute('title')
            || '';
          navItems.push({ role, name: String(rawName).replace(/\s+/g, ' ').trim().slice(0, 80) });
          if (navItems.length >= 40) break outer;
        }
      }
    }
    const menuSelector = '[role="menu"]';
    const visibleMenus = Array.from(document.querySelectorAll(menuSelector)).filter(isVisible);
    const seenMenuItems = new Set();
    outerMenus: for (const menu of visibleMenus) {
      for (const el of menu.querySelectorAll('[role="menuitem"]')) {
        if (seenMenuItems.has(el) || !isVisible(el)) continue;
        seenMenuItems.add(el);
        const rawName = el.getAttribute('aria-label')
          || el.innerText
          || el.textContent
          || el.getAttribute('title')
          || '';
        menuItems.push({
          role: el.getAttribute('role') || 'menuitem',
          name: String(rawName).replace(/\s+/g, ' ').trim().slice(0, 80),
        });
        if (menuItems.length >= 40) break outerMenus;
      }
    }
    return {
      lang: document.documentElement.lang || null,
      settingsDialogVisible: Boolean(settings),
      onboardingDialogVisible: onboardingVisible,
      rootInert: root ? root.inert === true : null,
      visibleSettingsNavItems: navItems,
      visibleMenuItems: menuItems,
    };
  });
}

function isSafeScreenshotPageUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { safe: false, reason: 'unparseable-page-url' };
  }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
    return { safe: false, reason: 'unexpected-origin' };
  }
  if (/(token|code|auth|secret)/i.test(rawUrl)) {
    return { safe: false, reason: 'sensitive-url-content' };
  }
  return { safe: true, reason: null };
}

async function captureSafeFailureScreenshot(page, phase, workDir, redact) {
  try {
    assertHostedCiRunner(workDir);
  } catch {
    return { status: 'skipped', reason: 'hosted-runner-check-failed' };
  }
  const urlCheck = isSafeScreenshotPageUrl(page.url());
  if (!urlCheck.safe) {
    return { status: 'skipped', reason: urlCheck.reason };
  }
  try {
    let target = await firstVisible(page.locator(SETTINGS_DIALOG));
    if (!target) {
      target = await firstVisible(page.locator(ONBOARDING_DIALOGS));
    }
    if (!target) {
      return { status: 'skipped', reason: 'no-safe-dialog-region' };
    }
    const failuresDir = path.join(workDir, 'failures');
    await mkdir(failuresDir, { recursive: true });
    const fileName = `navigation-failure-${phase}.png`;
    const png = await target.screenshot({ type: 'png', timeout: 5000, animations: 'disabled' });
    await writeFile(path.join(failuresDir, fileName), png);
    return { status: 'saved', file: fileName };
  } catch (err) {
    return { status: 'skipped', reason: 'capture-failed', detail: sanitizeDiagnosticText(err, redact, 160) };
  }
}

async function captureEvidenceScreenshot(page, targetLocator, fileName) {
  const screenshotsDir = process.env.UI4B_SCREENSHOTS;
  const workDir = process.env.UI4B_WORK_DIR;
  assertHostedCiRunner(workDir);
  if (!screenshotsDir || !path.isAbsolute(screenshotsDir)) {
    throw new Error('Refusing evidence screenshot: UI4B_SCREENSHOTS must be an absolute path.');
  }
  const urlCheck = isSafeScreenshotPageUrl(page.url());
  if (!urlCheck.safe) {
    throw new Error(`Refusing evidence screenshot ${fileName}: unsafe page URL (${urlCheck.reason}).`);
  }
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(targetLocator).toBeVisible({ timeout: 10_000 });
  await mkdir(screenshotsDir, { recursive: true });
  const png = await targetLocator.screenshot({ type: 'png', timeout: 10_000, animations: 'disabled' });
  assert.ok(png && png.length > 0, `Screenshot ${fileName} must be non-empty.`);
  await writeFile(path.join(screenshotsDir, fileName), png);
}

async function collectNavigationDiagnostics({ page, phase, step, error, pageErrors, consoleErrors, clientScripts, redact }) {
  const diagnostic = {
    phase,
    step,
    lang: null,
    settingsDialogVisible: false,
    onboardingDialogVisible: false,
    rootInert: null,
    visibleSettingsNavItems: [],
    visibleMenuItems: [],
    clientScriptResources: [],
    pageErrors: [],
    consoleErrors: [],
    screenshot: { status: 'skipped', reason: 'not-attempted' },
  };

  try {
    const dom = await collectNavigationDomSnapshot(page);
    diagnostic.lang = typeof dom.lang === 'string' ? dom.lang.slice(0, 32) : null;
    diagnostic.settingsDialogVisible = Boolean(dom.settingsDialogVisible);
    diagnostic.onboardingDialogVisible = Boolean(dom.onboardingDialogVisible);
    diagnostic.rootInert = typeof dom.rootInert === 'boolean' ? dom.rootInert : null;
    diagnostic.visibleSettingsNavItems = (dom.visibleSettingsNavItems || []).slice(0, 40).map((item) => ({
      role: String(item.role ?? '').slice(0, 24),
      name: sanitizeDiagnosticText(item.name, redact, 80),
    }));
    diagnostic.visibleMenuItems = (dom.visibleMenuItems || []).slice(0, 40).map((item) => ({
      role: String(item.role ?? '').slice(0, 24),
      name: sanitizeDiagnosticText(item.name, redact, 80),
    }));
  } catch (err) {
    diagnostic.domSnapshotError = sanitizeDiagnosticText(err, redact, 160);
  }

  try {
    const resources = clientScripts.slice(-200);
    await Promise.allSettled(resources.map(async (record) => {
      if (record.responseBodySize !== null || record.state === 'failed') return;
      try {
        const sizes = await withTimeout(record.request.sizes(), 1500, 'sizes-timeout');
        record.responseBodySize = sizes.responseBodySize;
      } catch {
        /* size unavailable; leave null */
      }
    }));
    const ordered = [
      ...resources.filter((record) => record.productHint),
      ...resources.filter((record) => !record.productHint),
    ].slice(0, 16);
    diagnostic.clientScriptResources = ordered.map((record) => ({
      pathname: sanitizeDiagnosticText(record.pathname, redact, 200),
      resourceType: String(record.resourceType || '').slice(0, 24),
      productHint: Boolean(record.productHint),
      status: typeof record.status === 'number' ? record.status : null,
      state: String(record.state || ''),
      responseBodySize: Number.isFinite(record.responseBodySize) ? record.responseBodySize : null,
      durationMs: Math.max(0, (record.finishedAt ?? record.responseAt ?? Date.now()) - record.startedAt),
      ...(record.failure ? { failure: sanitizeDiagnosticText(record.failure, redact, 120) } : {}),
    }));
  } catch (err) {
    diagnostic.resourceError = sanitizeDiagnosticText(err, redact, 120);
  }

  diagnostic.pageErrors = pageErrors.slice(-10).map((item) => sanitizeDiagnosticText(item, redact, 400));
  diagnostic.consoleErrors = consoleErrors.slice(-10).map((item) => sanitizeDiagnosticText(item, redact, 400));
  diagnostic.screenshot = await captureSafeFailureScreenshot(page, phase, process.env.UI4B_WORK_DIR, redact);
  diagnostic.error = sanitizeDiagnosticText(error, redact, 800);
  return diagnostic;
}

async function openPluginSettingsPage(page, {
  pageErrors = [],
  consoleErrors = [],
  clientScripts = [],
  redact = redactSecrets,
} = {}) {
  const deadline = Date.now() + 60_000;
  const remaining = () => Math.max(0, deadline - Date.now());
  const bounded = (ms) => Math.min(ms, remaining());
  const clickTimeout = () => Math.max(1, Math.min(5000, remaining()));
  const onboardingDialogs = page.locator(ONBOARDING_DIALOGS);
  const fallbackTrigger = page
    .getByRole('button', { name: RE_SETTINGS })
    .and(page.locator('button[aria-haspopup="dialog"]'));
  const accountMenuTrigger = page
    .getByRole('button', { name: RE_ACCOUNT_MENU })
    .and(page.locator('button[aria-haspopup="menu"]'));
  let phase = NAV_PHASE.HOST_NOT_READY;
  let step = 'host-ui-ready';

  try {
    // a. Wait for a real host UI surface: onboarding dialog, fallback settings trigger, or account menu trigger.
    const ready = await waitForCondition(async () => {
      if (await firstVisible(onboardingDialogs)) return 'onboarding-dialog';
      if (await firstVisible(fallbackTrigger)) return 'fallback-settings-trigger';
      if (await firstVisible(accountMenuTrigger)) return 'account-menu-trigger';
      return null;
    }, bounded(15_000), 200);
    if (!ready) {
      throw new Error('Host UI not ready: no onboarding dialog or settings trigger became visible.');
    }

    // b. Complete onboarding with real clicks only; proceed once dialogs are gone and #root is no longer inert.
    step = 'onboarding';
    let onboardingActions = 0;
    let quietSince = null;
    let onboardingComplete = false;
    const onboardingDeadline = Math.min(deadline, Date.now() + 20_000);
    const onboardingRemaining = () => Math.max(0, onboardingDeadline - Date.now());
    while (onboardingRemaining() > 0) {
      const dialog = await firstVisible(onboardingDialogs);
      if (!dialog) {
        const inert = await readRootInert(page).catch(() => null);
        if (inert === false) {
          if (quietSince === null) quietSince = Date.now();
          if (Date.now() - quietSince >= 750) {
            onboardingComplete = true;
            break;
          }
        } else {
          quietSince = null;
        }
        await sleep(150);
        continue;
      }
      quietSince = null;
      const action = await findVisibleOnboardingAction(page);
      if (!action) {
        await sleep(200);
        continue;
      }
      onboardingActions += 1;
      if (onboardingActions > 8) {
        throw new Error('Onboarding required more than 8 safe actions.');
      }
      await action.click({ timeout: Math.max(1, Math.min(5000, onboardingRemaining())) });
      await action.waitFor({
        state: 'hidden',
        timeout: Math.max(1, Math.min(5000, onboardingRemaining())),
      }).catch(() => {});
      await sleep(150);
    }
    if (!onboardingComplete) {
      throw new Error('Onboarding budget exhausted before completing (20_000ms independent limit, capped by the 60s navigation deadline).');
    }
    if (remaining() <= 0) throw new Error('Navigation budget exhausted before opening settings.');

    // c. Open settings from the account menu, or from the fallback settings trigger when it is the real entry.
    phase = NAV_PHASE.SETTINGS_NOT_OPENED;
    step = 'settings-trigger';
    const triggerKind = await waitForCondition(async () => {
      if (await firstVisible(fallbackTrigger)) return 'fallback';
      if (await firstVisible(accountMenuTrigger)) return 'account-menu';
      return null;
    }, bounded(10_000), 200);
    if (!triggerKind) {
      throw new Error('No settings trigger (fallback or account menu) is visible.');
    }

    if (triggerKind === 'fallback') {
      step = 'fallback-settings-trigger';
      const fallback = await firstVisible(fallbackTrigger);
      if (!fallback) throw new Error('Fallback settings trigger disappeared before click.');
      await fallback.click({ timeout: clickTimeout() });
    } else {
      step = 'account-menu-trigger';
      const accountMenu = await firstVisible(accountMenuTrigger);
      if (!accountMenu) throw new Error('Account menu trigger disappeared before click.');
      await accountMenu.click({ timeout: clickTimeout() });
      step = 'settings-menu-item';
      const settingsMenuItem = await waitForVisibleMenuItem(page, RE_SETTINGS_MENU, bounded(5000));
      if (!settingsMenuItem) throw new Error('Account menu did not show a visible Settings menu item.');
      await settingsMenuItem.click({ timeout: clickTimeout() });
    }

    step = 'settings-dialog-visible';
    const settingsDialog = await waitForVisible(page.locator(SETTINGS_DIALOG), bounded(15_000));
    if (!settingsDialog) {
      throw new Error('Settings dialog [role="dialog"][data-shortcut-modal="settings"] did not become visible.');
    }

    // d. Locate the product section button inside the confirmed settings dialog.
    phase = NAV_PHASE.PLUGIN_ENTRY_MISSING;
    step = 'plugin-nav-item';
    const pluginEntry = await waitForVisibleIn(settingsDialog, 'button', RE_PLUGIN_ENTRY, bounded(15_000));
    if (!pluginEntry) {
      throw new Error('Plugin auto update navigation entry is missing inside the visible settings dialog.');
    }
    phase = NAV_PHASE.PANEL_NOT_MOUNTED;
    await pluginEntry.click({ timeout: clickTimeout() });

    // e. Wait for the Chinese product cards to mount, preserving the previous assertions and timeout scale.
    step = 'chinese-card-mount';
    for (const title of ['检查时机', '更新范围', '更新范围预览']) {
      const timeout = Math.min(15_000, remaining());
      if (timeout <= 0) throw new Error('Navigation deadline exceeded before the plugin panel mounted.');
      await expect(page.getByText(title, { exact: true })).toBeVisible({ timeout });
    }
  } catch (error) {
    let diagnostic;
    try {
      diagnostic = await collectNavigationDiagnostics({
        page, phase, step, error, pageErrors, consoleErrors, clientScripts, redact,
      });
    } catch (collectError) {
      diagnostic = {
        phase,
        step,
        error: sanitizeDiagnosticText(error, redact, 800),
        diagnosticsError: sanitizeDiagnosticText(collectError, redact, 200),
        screenshot: { status: 'skipped', reason: 'diagnostic-collection-failed' },
      };
    }
    throw new Error(`[phase=${phase}] UI-4B settings navigation failed (${step}): ${JSON.stringify(diagnostic)}`);
  }
}

test.describe.serial('UI-4B-2 real DSH Web full validation', () => {
  let registry = null;
  let host = null;
  let hostController = null;
  let context = null;
  let page = null;
  let apiSeq = 0;
  let inAuthBootstrap = false;
  let expectedFailureRule = null;
  let onRunResponseBoundary = null;
  let runBoundaryCrossed = false;
  let removeCommand = null;
  const pageErrors = [];
  const consoleErrors = [];
  const apiRecords = [];
  const apiByRequest = new Map();
  const clientScripts = [];
  const state = { b01: false, b02: false, b03: false };

  const redactSafe = (value) =>
    host ? host.redact(value) : hostController ? hostController.redact(value) : redactSecrets(value);
  const matchApi = (item, pathname, method) =>
    (!pathname || item.pathname === pathname) && (!method || item.method === method);
  const countIssued = (pathname, method) =>
    apiRecords.filter((item) => matchApi(item, pathname, method)).length;
  const countCompleted = (pathname, method) =>
    apiRecords.filter((item) => matchApi(item, pathname, method) && item.state === 'completed' && item.status === 200).length;
  const isFailureRecord = (item) =>
    item.state === 'failed' || (item.status !== null && item.status >= 400);
  const maybeMarkExpectedFailure = (record) => {
    if (record.preAuth || record.expectedFailure || !expectedFailureRule) return;
    const rule = expectedFailureRule;
    if (rule.used >= rule.maxCount) return;
    if (rule.pathname && record.pathname !== rule.pathname) return;
    if (rule.method && record.method !== rule.method) return;
    if (rule.allowedStatus !== undefined && record.status === rule.allowedStatus) {
      rule.used += 1;
      record.expectedFailure = true;
      return;
    }
    if (rule.allowedAbortOnly && record.state === 'failed' && /ERR_ABORTED|abort/i.test(String(record.failure || ''))) {
      rule.used += 1;
      record.expectedFailure = true;
      return;
    }
    if (rule.allowedNetworkFail && record.state === 'failed') {
      rule.used += 1;
      record.expectedFailure = true;
    }
  };
  const countFailed = (pathname, method) =>
    apiRecords.filter((item) => !item.preAuth && !item.expectedFailure && matchApi(item, pathname, method) && isFailureRecord(item)).length;
  const failedApiDetails = () =>
    JSON.stringify(
      apiRecords
        .filter((item) => !item.preAuth && !item.expectedFailure && isFailureRecord(item))
        .map((item) => ({
          seq: item.seq,
          method: item.method,
          pathname: item.pathname,
          state: item.state,
          status: item.status,
          failure: item.failure ? redactSafe(item.failure) : null,
        })),
    );
  const assertStrictPreAuthFailures = () => {
    const preAuthFailures = apiRecords.filter((item) => item.preAuth && isFailureRecord(item));
    const unexpected = preAuthFailures.filter((item) => !(
      item.method === 'GET'
      && item.pathname === '/dsh-auto-update/status'
      && (item.status === 401 || item.status === 403 || item.state === 'failed')
    ));
    assert.deepEqual(
      unexpected.map((item) => ({
        seq: item.seq,
        method: item.method,
        pathname: item.pathname,
        state: item.state,
        status: item.status,
        failure: item.failure ? redactSafe(item.failure) : null,
      })),
      [],
      'Unexpected pre-authentication API failures',
    );
  };
  const countInFlight = (pathname, method) =>
    apiRecords.filter((item) => matchApi(item, pathname, method) && item.state === 'in-flight').length;
  const inFlightApiDetails = (pathname, method) =>
    JSON.stringify(
      apiRecords
        .filter((item) => matchApi(item, pathname, method) && item.state === 'in-flight')
        .map((item) => ({
          seq: item.seq,
          method: item.method,
          pathname: item.pathname,
          state: item.state,
          status: item.status,
          finished: item.finished,
          bodyParsed: item.bodyParsed,
        })),
    );
  const waitForNoInFlight = async (timeoutMs, label) => {
    try {
      await expect.poll(() => countInFlight(), { timeout: timeoutMs }).toBe(0);
    } catch (error) {
      throw new Error(
        `${label} (in-flight: ${inFlightApiDetails()}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  const latestCompleted = (pathname, method) => {
    for (let i = apiRecords.length - 1; i >= 0; i -= 1) {
      const item = apiRecords[i];
      if (matchApi(item, pathname, method) && item.state === 'completed') return item;
    }
    return null;
  };
  const finalizeRecordIfReady = (record) => {
    if (record.state !== 'failed' && record.finished && record.bodyParsed) {
      record.state = 'completed';
    }
  };

  // Reusable UI helpers scoped strictly to SETTINGS_DIALOG / active modal.
  const settingsDialog = () => page.locator(SETTINGS_DIALOG);
  const scopeModeSelect = () =>
    settingsDialog().getByRole('combobox').filter({ has: page.locator('option[value="all"]') });
  const switchFor = (name) => settingsDialog().getByRole('switch', { name });
  const manageBtn = (list = '白名单') => settingsDialog().getByRole('button', { name: `管理${list}`, exact: true });
  const listModal = (list = '白名单') => page.getByRole('dialog', { name: `管理${list}` });
  const confirmModal = () => page.getByRole('dialog', { name: '保存设置并检查更新？' });
  const searchInput = (dialog) => dialog.getByRole('textbox', { name: '搜索插件名称或完整包名' });
  const checkboxFor = (dialog, pkgName) =>
    dialog.getByRole('checkbox', { name: new RegExp(escapeRe(pkgName)) });
  const previewRefreshBtn = () => settingsDialog().getByRole('button', { name: '刷新更新范围预览' });
  const saveBtn = () => settingsDialog().getByRole('button', { name: '保存', exact: true });
  const runBtn = () => settingsDialog().getByRole('button', { name: '立即检查', exact: true });
  const assertDirty = async (expected = true) => {
    for (const pos of ['top', 'bottom']) {
      await expect(settingsDialog().locator(`[data-unsaved-notice="${pos}"]`)).toHaveCount(expected ? 1 : 0);
    }
  };

  const waitNextPreview = async (triggerFn, timeoutMs = 15_000) => {
    const before = countCompleted('/dsh-auto-update/scope/preview', 'POST');
    await triggerFn();
    await expect.poll(() => countCompleted('/dsh-auto-update/scope/preview', 'POST'), { timeout: timeoutMs }).toBeGreaterThanOrEqual(before + 1);
    await waitForNoInFlight(15_000, 'Preview request did not settle');
    return latestCompleted('/dsh-auto-update/scope/preview', 'POST');
  };

  const applyScopeDraftInUi = async ({ mode, includeEnabled, excludeEnabled }) => {
    const select = scopeModeSelect();
    const curMode = await select.inputValue();
    const needsSwitchCheck = includeEnabled !== undefined || excludeEnabled !== undefined;

    if (needsSwitchCheck) {
      if (curMode !== 'enabled') {
        await waitNextPreview(() => select.selectOption('enabled'));
      }
      if (includeEnabled !== undefined) {
        const inc = switchFor(/^白名单开关/);
        await expect(inc).toBeEnabled();
        const checked = (await inc.getAttribute('aria-checked')) === 'true';
        if (checked !== includeEnabled) {
          await waitNextPreview(() => inc.click());
        }
      }
      if (excludeEnabled !== undefined) {
        const exc = switchFor(/^黑名单开关/);
        await expect(exc).toBeEnabled();
        const checked = (await exc.getAttribute('aria-checked')) === 'true';
        if (checked !== excludeEnabled) {
          await waitNextPreview(() => exc.click());
        }
      }
    }

    const modeNow = await select.inputValue();
    if (modeNow !== mode) {
      await waitNextPreview(() => select.selectOption(mode));
    }
    await waitForNoInFlight(15_000, 'applyScopeDraftInUi did not settle');
    return latestCompleted('/dsh-auto-update/scope/preview', 'POST');
  };

  const saveCurrentDraftAndVerify = async (label = 'save') => {
    const cfgIssuedBefore = countIssued('/dsh-auto-update/config', 'POST');
    const cfgCompletedBefore = countCompleted('/dsh-auto-update/config', 'POST');
    const statusBefore = countCompleted('/dsh-auto-update/status', 'GET');
    const previewBefore = countCompleted('/dsh-auto-update/scope/preview', 'POST');

    await saveBtn().click();
    await expect.poll(() => countCompleted('/dsh-auto-update/config', 'POST'), { timeout: 15_000 }).toBe(cfgCompletedBefore + 1);
    const saveRecord = latestCompleted('/dsh-auto-update/config', 'POST');
    assert.ok(saveRecord && saveRecord.status === 200 && saveRecord.json?.ok === true, `Expected ${label} HTTP 200 ok=true`);

    await expect.poll(() => countCompleted('/dsh-auto-update/status', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(statusBefore + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/scope/preview', 'POST'), { timeout: 15_000 }).toBeGreaterThanOrEqual(previewBefore + 1);
    await waitForNoInFlight(15_000, `${label} post-save API requests did not settle`);
    await assertDirty(false);
    await expect(saveBtn()).toBeEnabled();
    await expect(runBtn()).toBeEnabled();
    assert.equal(countIssued('/dsh-auto-update/config', 'POST'), cfgIssuedBefore + 1, `${label} should issue exactly 1 POST /config`);
    return saveRecord.json.config;
  };

  const verifyProfileUnchanged = async () => {
    const profile = await host.readDiskProfileState();
    for (const pkg of FIXTURE_PACKAGES) {
      assert.equal(profile.installedVersions[pkg.name], '1.0.0', `Expected ${pkg.name}@1.0.0`);
      assert.equal(profile.bundles.includes(pkg.name), pkg.initialEnabled, `Expected enabled=${pkg.initialEnabled} for ${pkg.name}`);
    }
    return profile;
  };

  const stopHostCleanly = async () => {
    if (page && !page.isClosed()) {
      await page.goto('about:blank', { waitUntil: 'load', timeout: 10_000 }).catch(() => {});
    }
    await waitForNoInFlight(5_000, 'API requests before host stop').catch(() => {});
    await (host?.stop?.() ?? hostController?.stop?.());
    host = null;
    hostController = null;
  };

  const startAndLoginHost = async () => {
    const workDir = process.env.UI4B_WORK_DIR;
    host = await startDshWeb({
      workDir,
      registryUrl: registry.url,
      timeoutMs: 90_000,
      onSpawn: (controller) => {
        hostController = controller;
      },
    });
    const statusBefore = countCompleted('/dsh-auto-update/status', 'GET');
    const logBefore = countCompleted('/dsh-auto-update/log', 'GET');
    const previewBefore = countCompleted('/dsh-auto-update/scope/preview', 'POST');

    inAuthBootstrap = true;
    try {
      await host.authenticatePage(page);
    } finally {
      inAuthBootstrap = false;
    }
    assertStrictPreAuthFailures();
    await openPluginSettingsPage(page, { pageErrors, consoleErrors, clientScripts, redact: redactSafe });
    await expect.poll(() => countCompleted('/dsh-auto-update/status', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(statusBefore + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/log', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(logBefore + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/scope/preview', 'POST'), { timeout: 15_000 }).toBeGreaterThanOrEqual(previewBefore + 1);
    await waitForNoInFlight(15_000, 'Post-restart initial requests did not settle');
  };

  const cleanup = async () => {
    expectedFailureRule = null;
    try {
      await context?.close();
    } finally {
      context = null;
      page = null;
      try {
        await (host?.stop?.() ?? hostController?.stop?.());
      } finally {
        host = null;
        hostController = null;
        try {
          await registry?.close?.();
        } finally {
          registry = null;
        }
      }
    }
  };

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(150_000);
    const workDir = process.env.UI4B_WORK_DIR;
    assertHostedCiRunner(workDir);
    if (!process.env.UI4B_CHROMIUM_PATH) {
      throw new Error('Refusing UI-4B-2 run: UI4B_CHROMIUM_PATH must point to the prepared Chromium executable.');
    }

    try {
      registry = await createFixtureRegistry({
        workDir,
        phase: 'quiet',
        allowTarball100: false,
      });
      host = await startDshWeb({
        workDir,
        registryUrl: registry.url,
        timeoutMs: 90_000,
        onSpawn: (controller) => {
          hostController = controller;
        },
      });

      context = await browser.newContext({
        locale: 'zh-CN',
        viewport: { width: 1440, height: 900 },
      });
      page = await context.newPage();
      page.on('pageerror', (err) => pageErrors.push(redactSafe(err)));
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(redactSafe(msg.text()));
      });
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (!url.pathname.startsWith('/dsh-auto-update')) return;
        const record = {
          seq: ++apiSeq,
          method: request.method(),
          pathname: url.pathname,
          preAuth: inAuthBootstrap,
          expectedFailure: false,
          state: 'in-flight',
          status: null,
          ok: null,
          json: null,
          bodyParsed: false,
          finished: false,
          failure: null,
        };
        apiRecords.push(record);
        apiByRequest.set(request, record);
      });
      page.on('response', async (response) => {
        const request = response.request();
        const url = new URL(response.url());
        if (!url.pathname.startsWith('/dsh-auto-update')) return;
        let record = apiByRequest.get(request);
        if (!record) {
          record = {
            seq: ++apiSeq,
            method: request.method(),
            pathname: url.pathname,
            preAuth: inAuthBootstrap,
            expectedFailure: false,
            state: 'in-flight',
            status: null,
            ok: null,
            json: null,
            bodyParsed: false,
            finished: false,
            failure: null,
          };
          apiRecords.push(record);
          apiByRequest.set(request, record);
        }
        record.status = response.status();
        record.ok = response.ok();
        if (record.status >= 400) {
          maybeMarkExpectedFailure(record);
        }
        // Switch registry phase synchronously BEFORE async body parsing when /run responds.
        if (record.pathname === '/dsh-auto-update/run' && record.method === 'POST' && onRunResponseBoundary) {
          const cb = onRunResponseBoundary;
          onRunResponseBoundary = null;
          cb(record);
        }
        try {
          record.json = await response.json();
        } catch {
          record.json = null;
        }
        record.bodyParsed = true;
        finalizeRecordIfReady(record);
      });
      page.on('requestfinished', (request) => {
        const record = apiByRequest.get(request);
        if (!record) return;
        record.finished = true;
        finalizeRecordIfReady(record);
      });
      page.on('requestfailed', (request) => {
        const record = apiByRequest.get(request);
        if (!record) return;
        record.state = 'failed';
        record.failure = redactSafe(request.failure()?.errorText || 'requestfailed');
        maybeMarkExpectedFailure(record);
      });
      // Bounded, pathname-only tracking of same-origin script resources for navigation diagnostics.
      page.on('request', (request) => {
        try {
          if (!host) return;
          const url = new URL(request.url());
          if (url.origin !== host.origin) return;
          let decoded = url.pathname + url.search;
          try {
            decoded = decodeURIComponent(decoded);
          } catch {
            /* keep encoded form for matching only */
          }
          const productHint = /dsh-plugin-auto-update/i.test(decoded);
          if (request.resourceType() !== 'script' && !productHint) return;
          clientScripts.push({
            pathname: url.pathname,
            resourceType: request.resourceType(),
            productHint,
            state: 'in-flight',
            status: null,
            startedAt: Date.now(),
            responseAt: null,
            finishedAt: null,
            responseBodySize: null,
            failure: null,
            request,
          });
          if (clientScripts.length > 200) clientScripts.shift();
        } catch {
          /* ignore malformed resource URL */
        }
      });
      page.on('response', (response) => {
        const record = clientScripts.find((item) => item.request === response.request());
        if (!record) return;
        record.status = response.status();
        record.responseAt = Date.now();
      });
      page.on('requestfinished', (request) => {
        const record = clientScripts.find((item) => item.request === request);
        if (!record) return;
        record.finishedAt = Date.now();
        record.state = 'finished';
        request.sizes().then((sizes) => {
          record.responseBodySize = sizes.responseBodySize;
        }).catch(() => {});
      });
      page.on('requestfailed', (request) => {
        const record = clientScripts.find((item) => item.request === request);
        if (!record) return;
        record.finishedAt = Date.now();
        record.state = 'failed';
        record.failure = redactSafe(request.failure()?.errorText || 'requestfailed');
      });
    } catch (err) {
      const safeMsg = redactSafe(err instanceof Error ? err.message : String(err));
      await cleanup();
      throw new Error(safeMsg);
    }
  });

  test.afterAll(async () => {
    test.setTimeout(30_000);
    await cleanup();
  });

  test('B01 verifies real DSH host version, local package load, and settings page mount', async () => {
    test.setTimeout(90_000);
    const summary = JSON.parse(await readFile(host.prepSummaryPath, 'utf8'));
    assert.equal(summary.dshVersion, PINNED_DSH_VERSION);
    assert.equal(summary.productPackage.name, PRODUCT_PKG_NAME);
    assert.ok(summary.productPackage.spec.startsWith('file:'));
    assert.ok(
      summary.pluginUninstallCommand === 'remove' || summary.pluginUninstallCommand === 'uninstall',
      `Expected pluginUninstallCommand to be remove/uninstall, got ${summary.pluginUninstallCommand}`,
    );
    removeCommand = summary.pluginUninstallCommand;

    const unauthStatus = await fetch(`${host.origin}/dsh-auto-update/status`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    assert.ok(
      unauthStatus.status === 401 || unauthStatus.status === 403,
      `Expected unauthenticated /status to reject with 401/403, got ${unauthStatus.status}`,
    );

    inAuthBootstrap = true;
    try {
      await host.authenticatePage(page);
    } finally {
      inAuthBootstrap = false;
    }

    const logEntries = await host.readHostLogEntries();
    assert.ok(
      logEntries.some((entry) => entry.event === 'pm-service' && String(entry.message || '').includes('pluginManager 注入成功')),
      'Expected pluginManager injection success in host log.',
    );
    assert.ok(
      logEntries.some((entry) => entry.event === 'armed'),
      'Expected plugin armed entry in host log.',
    );
    assert.equal(
      logEntries.filter((entry) => entry.event === 'gui-register-failed' || entry.event === 'config-invalid').length,
      0,
      'Unexpected gui-register-failed or config-invalid entry in host log.',
    );
    assert.equal(
      logEntries.filter((entry) => entry.event === 'checked' || entry.event === 'fix-start' || entry.event === 'updated').length,
      0,
      'Unexpected background run/fix/update entry during B01.',
    );

    await openPluginSettingsPage(page, { pageErrors, consoleErrors, clientScripts, redact: redactSafe });
    assert.deepEqual(pageErrors, []);
    state.b01 = true;
  });

  test('B02 verifies authenticated plugin routes, Chinese UI, card order, disk config, and quiet state', async () => {
    assert.ok(state.b01, 'B01 must pass before B02.');

    for (const [method, pathname] of [
      ['GET', '/dsh-auto-update/status'],
      ['GET', '/dsh-auto-update/log'],
      ['POST', '/dsh-auto-update/scope/preview'],
    ]) {
      const res = await fetch(`${host.origin}${pathname}`, {
        method,
        headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
        body: method === 'POST' ? '{}' : undefined,
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      assert.ok(
        res.status === 401 || res.status === 403,
        `Expected unauthenticated ${method} ${pathname} to reject with 401/403, got ${res.status}`,
      );
    }

    await expect.poll(() => countCompleted('/dsh-auto-update/status', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    await expect.poll(() => countCompleted('/dsh-auto-update/log', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    await expect.poll(() => countCompleted('/dsh-auto-update/scope/preview', 'POST'), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    await waitForNoInFlight(15_000, 'B02 initial API requests did not settle');

    const cardOrder = await page.evaluate((titles) => {
      const positions = titles.map((title) => {
        const node = Array.from(document.querySelectorAll('div,h1,h2,h3,section'))
          .find((el) => el.textContent?.trim() === title);
        return node ? node.getBoundingClientRect().top : -1;
      });
      return positions;
    }, CARD_TITLES);
    for (let i = 0; i < cardOrder.length; i += 1) {
      assert.ok(cardOrder[i] >= 0, `Missing card title: ${CARD_TITLES[i]}`);
      if (i > 0) {
        assert.ok(cardOrder[i] > cardOrder[i - 1], `Card order violation: ${CARD_TITLES[i - 1]} before ${CARD_TITLES[i]}`);
      }
    }

    const diskConfig = await host.readDiskConfig();
    assert.equal(diskConfig.enabled, false);
    assert.equal(diskConfig.autoApply, false);
    assert.equal(diskConfig.popupEnabled, false);
    assert.equal(diskConfig.cooldownHours, null);
    assert.deepEqual(diskConfig.updateScope, INITIAL_ALLOWLIST_CONFIG.updateScope);

    const statusResp = await page.evaluate(async () => {
      const res = await fetch('/dsh-auto-update/status', {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      return res.json();
    });
    assert.equal(statusResp.ok, true);
    assert.equal(statusResp.running, false);
    assert.equal(statusResp.last, null);
    assert.equal(statusResp.fix.running, false);
    assert.deepEqual(statusResp.config, diskConfig);

    await waitForNoInFlight(10_000, 'B02 status verification request did not settle');
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), 0);
    assert.equal(countIssued('/dsh-auto-update/fix', 'POST'), 0);
    assertStrictPreAuthFailures();
    assert.equal(countFailed(), 0, `Unexpected API failures after authentication: ${failedApiDetails()}`);
    assert.equal(countInFlight(), 0, `Unexpected in-flight API requests: ${inFlightApiDetails()}`);
    assert.deepEqual(registry.getQueriedPackages('quiet'), []);
    assert.deepEqual(registry.getUnexpectedQueries(), []);
    assert.deepEqual(registry.getTarballDownloads(), []);
    assert.deepEqual(registry.getViolations(), []);
    assert.deepEqual(pageErrors, []);

    await captureEvidenceScreenshot(page, settingsDialog(), 'B-S01-settings-scope.png');
    state.b02 = true;
  });

  test('B03 cross-checks real host bundle inventory and scope preview with zero version queries', async () => {
    assert.ok(state.b02, 'B02 must pass before B03.');

    const profileState = await host.readDiskProfileState();
    assert.ok(profileState.productSpec && profileState.productSpec.startsWith('file:'));
    assert.ok(profileState.bundles.includes(PRODUCT_PKG_NAME));
    for (const pkg of FIXTURE_PACKAGES) {
      assert.equal(profileState.dependencies[pkg.name], '1.0.0');
      assert.equal(profileState.installedVersions[pkg.name], '1.0.0');
      assert.equal(
        profileState.bundles.includes(pkg.name),
        pkg.initialEnabled,
        `Unexpected enabled state in profile bundles for ${pkg.name}`,
      );
    }

    registry.setPhase('preview', { allowTarball100: false });
    const previewResponsePromise = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/dsh-auto-update/scope/preview' && res.request().method() === 'POST',
    );
    await previewRefreshBtn().click();
    const previewResponse = await previewResponsePromise;
    assert.equal(previewResponse.status(), 200);
    const body = await previewResponse.json();

    assert.equal(body.ok, true);
    assert.equal(body.total, 6);
    assert.equal(body.included, 2);
    assert.equal(body.excluded, 4);
    assert.deepEqual(body.uninstalled, []);

    const expectedNames = FIXTURE_PACKAGES.map((pkg) => pkg.name).sort();
    const actualNames = body.plugins.map((item) => item.name).sort();
    assert.deepEqual(actualNames, expectedNames);

    const allowSet = new Set(INITIAL_ALLOWLIST_CONFIG.updateScope.include);
    for (const pkg of FIXTURE_PACKAGES) {
      const entry = body.plugins.find((item) => item.name === pkg.name);
      assert.ok(entry, `Missing preview item for ${pkg.name}`);
      assert.equal(entry.installed, true);
      assert.equal(entry.version, '1.0.0');
      assert.equal(entry.enabled, pkg.initialEnabled);
      const expectedIncluded = allowSet.has(pkg.name);
      assert.equal(entry.included, expectedIncluded);
      assert.equal(entry.reason, expectedIncluded ? 'allowlist' : 'not-allowlisted');
    }

    const dlg = settingsDialog();
    await expect(dlg.getByText(/2 个参与检查 · 4 个跳过/)).toBeVisible();
    await dlg.getByRole('button', { name: /查看插件详情/ }).click();
    await expect(dlg.getByRole('button', { name: /收起插件详情/ })).toBeVisible();
    await expect(dlg.getByText('参与检查（2）', { exact: true })).toBeVisible();
    await expect(dlg.getByText('跳过检查（4）', { exact: true })).toBeVisible();
    for (const pkg of FIXTURE_PACKAGES) {
      const escapedName = escapeRe(pkg.name);
      const statusLabel = pkg.initialEnabled ? '已启用' : '已停用';
      const entryPattern = new RegExp(`^${escapedName}(?:\\s*v1\\.0\\.0\\s*·\\s*${statusLabel})?$`);
      await expect(dlg.getByText(entryPattern).first()).toBeVisible();
    }
    await dlg.getByRole('button', { name: /收起插件详情/ }).click();

    await waitForNoInFlight(15_000, 'B03 preview API requests did not settle');
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), 0);
    assert.equal(countIssued('/dsh-auto-update/fix', 'POST'), 0);
    assert.equal(countFailed(), 0, `Unexpected API failures after authentication: ${failedApiDetails()}`);
    assert.deepEqual(registry.getQueriedPackages('preview'), []);
    assert.deepEqual(registry.getUnexpectedQueries(), []);
    assert.deepEqual(registry.getTarballDownloads('preview'), []);
    assert.deepEqual(registry.getViolations('preview'), []);
    assert.deepEqual(pageErrors, []);
    state.b03 = true;
  });

  test('B04 verifies four scope modes, seven combinations, lock states, and preference retention', async () => {
    test.setTimeout(120_000);
    assert.ok(state.b03, 'B03 must pass before B04.');
    registry.setPhase('b04-matrix', { allowTarball100: false });

    const dlg = settingsDialog();
    const cfgIssuedBefore = countIssued('/dsh-auto-update/config', 'POST');
    const runIssuedBefore = countIssued('/dsh-auto-update/run', 'POST');

    await dlg.getByRole('button', { name: /查看插件详情/ }).click();
    await expect(dlg.getByRole('button', { name: /收起插件详情/ })).toBeVisible();

    for (const row of SCOPE_MATRIX) {
      const previewRec = await applyScopeDraftInUi({
        mode: row.mode,
        includeEnabled: row.mode === 'enabled' ? row.includeEnabled : undefined,
        excludeEnabled: row.mode === 'enabled' ? row.excludeEnabled : undefined,
      });
      assert.ok(previewRec && previewRec.status === 200 && previewRec.json?.ok === true, `B04 ${row.id} preview failed`);
      const body = previewRec.json;
      const expectedIncludedCount = row.expectedLetters.length;
      const expectedExcludedCount = 6 - expectedIncludedCount;
      assert.equal(body.total, 6, `B04 ${row.id} total`);
      assert.equal(body.included, expectedIncludedCount, `B04 ${row.id} included`);
      assert.equal(body.excluded, expectedExcludedCount, `B04 ${row.id} excluded`);

      for (let i = 0; i < LETTERS.length; i += 1) {
        const letter = LETTERS[i];
        const name = PKG_BY_LETTER[letter];
        const item = body.plugins.find((entry) => entry.name === name);
        assert.ok(item, `B04 ${row.id} missing ${name}`);
        assert.equal(item.included, row.expectedLetters.includes(letter), `B04 ${row.id} included mismatch for ${name}`);
        assert.equal(item.reason, row.reasons[i], `B04 ${row.id} reason mismatch for ${name}`);
      }

      await expect(dlg.getByText(new RegExp(`${expectedIncludedCount} 个参与检查 · ${expectedExcludedCount} 个跳过`))).toBeVisible();
      if (expectedIncludedCount > 0) {
        await expect(dlg.getByText(`参与检查（${expectedIncludedCount}）`, { exact: true })).toBeVisible();
      } else {
        await expect(dlg.getByText(/参与检查（/)).toHaveCount(0);
      }
      if (expectedExcludedCount > 0) {
        await expect(dlg.getByText(`跳过检查（${expectedExcludedCount}）`, { exact: true })).toBeVisible();
      } else {
        await expect(dlg.getByText(/跳过检查（/)).toHaveCount(0);
      }

      // Check rendered group membership and reason labels in the DOM.
      const incHeader = expectedIncludedCount > 0 ? dlg.getByText(`参与检查（${expectedIncludedCount}）`, { exact: true }).locator('..') : null;
      const excHeader = expectedExcludedCount > 0 ? dlg.getByText(`跳过检查（${expectedExcludedCount}）`, { exact: true }).locator('..') : null;
      for (let i = 0; i < LETTERS.length; i += 1) {
        const letter = LETTERS[i];
        const name = PKG_BY_LETTER[letter];
        const isInc = row.expectedLetters.includes(letter);
        const container = isInc ? incHeader : excHeader;
        const reasonKey = row.mode === 'blocklist' && row.reasons[i] === 'all' ? 'blocklist-all' : row.reasons[i];
        const expectedText = REASON_LABEL[reasonKey];
        const rowPattern = new RegExp(`${escapeRe(name)}`);
        await expect(container.getByText(rowPattern).first()).toBeVisible();
        await expect(container.getByText(expectedText, { exact: true }).first()).toBeVisible();
      }

      const incSwitch = switchFor(/^白名单开关/);
      const excSwitch = switchFor(/^黑名单开关/);
      if (row.includeSwitch.locked) {
        await expect(incSwitch).toBeDisabled();
        await expect(incSwitch).toHaveAttribute('title', '由当前模式决定');
      } else {
        await expect(incSwitch).toBeEnabled();
      }
      await expect(incSwitch).toHaveAttribute('aria-checked', String(row.includeSwitch.checked));

      if (row.excludeSwitch.locked) {
        await expect(excSwitch).toBeDisabled();
        await expect(excSwitch).toHaveAttribute('title', '由当前模式决定');
      } else {
        await expect(excSwitch).toBeEnabled();
      }
      await expect(excSwitch).toHaveAttribute('aria-checked', String(row.excludeSwitch.checked));

      await expect(manageBtn('白名单')).toBeEnabled();
      await expect(manageBtn('黑名单')).toBeEnabled();

      if (row.id === 'enabled-both') {
        await captureEvidenceScreenshot(page, dlg, 'B-S02-enabled-preview.png');
      }
    }

    // Switching back from blocklist to enabled must preserve both switch preferences as true (ACE).
    await waitNextPreview(() => scopeModeSelect().selectOption('enabled'));
    await expect(switchFor(/^白名单开关/)).toBeChecked();
    await expect(switchFor(/^黑名单开关/)).toBeChecked();
    await expect(dlg.getByText(/3 个参与检查 · 3 个跳过/)).toBeVisible();

    // Restore original draft (allowlist, includeEnabled: false, excludeEnabled: false) cleanly.
    await applyScopeDraftInUi({ mode: 'allowlist', includeEnabled: false, excludeEnabled: false });
    await assertDirty(false);
    await dlg.getByRole('button', { name: /收起插件详情/ }).click();

    assert.equal(countIssued('/dsh-auto-update/config', 'POST'), cfgIssuedBefore);
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), runIssuedBefore);
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.deepEqual(registry.getQueriedPackages('b04-matrix'), []);
    assert.deepEqual(registry.getTarballDownloads('b04-matrix'), []);
    assert.deepEqual(pageErrors, []);
  });

  test('B05 verifies list management modal search, batch actions, conflicts, cancel rollback, and draft-only confirm', async () => {
    test.setTimeout(90_000);
    assert.ok(state.b03, 'B03 must pass before B05.');
    registry.setPhase('b05-list-modal', { allowTarball100: false });

    const dlg = settingsDialog();
    const diskBefore = await host.readDiskConfig();
    const cfgBefore = countIssued('/dsh-auto-update/config', 'POST');

    // In allowlist mode, blocklist is locked off but still manageable and shows C/E conflicts.
    await manageBtn('黑名单').click();
    const blockDialog = listModal('黑名单');
    await expect(blockDialog).toBeVisible();
    await expect(blockDialog.getByText(/当前模式未使用黑名单/)).toBeVisible();
    await expect(checkboxFor(blockDialog, PKG_BY_LETTER.C)).toBeDisabled();
    await expect(checkboxFor(blockDialog, PKG_BY_LETTER.E)).toBeDisabled();
    await expect(blockDialog.getByText('已在白名单', { exact: true })).toHaveCount(2);
    await expect(blockDialog.getByText(/已在白名单中的插件，需先从白名单移除后才能添加/)).toBeVisible();
    await captureEvidenceScreenshot(page, blockDialog, 'B-S03-list-conflict.png');
    await blockDialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(blockDialog).toHaveCount(0);

    // Switch to enabled with both switches OFF; allowlist is inactive but still editable and respects blocklist conflicts.
    await applyScopeDraftInUi({ mode: 'enabled', includeEnabled: false, excludeEnabled: false });
    const previewsBeforeModal = countIssued('/dsh-auto-update/scope/preview', 'POST');

    await manageBtn('白名单').click();
    const allowDialog = listModal('白名单');
    await expect(allowDialog).toBeVisible();
    await expect(allowDialog.getByText('白名单当前已关闭，开启后将使用这些设置。', { exact: true })).toBeVisible();
    await expect(checkboxFor(allowDialog, PKG_BY_LETTER.B)).toBeDisabled();
    await expect(checkboxFor(allowDialog, PKG_BY_LETTER.F)).toBeDisabled();
    await expect(allowDialog.getByText('已在黑名单', { exact: true })).toHaveCount(2);

    // Case-insensitive search by short name and full package name, plus empty match and clear.
    await searchInput(allowDialog).fill('PLUGIN-A');
    await expect(allowDialog.getByRole('checkbox')).toHaveCount(1);
    await expect(checkboxFor(allowDialog, PKG_BY_LETTER.A)).toBeVisible();
    await searchInput(allowDialog).fill('@DSH-CI-FIXTURE/PLUGIN-C');
    await expect(allowDialog.getByRole('checkbox')).toHaveCount(1);
    await expect(checkboxFor(allowDialog, PKG_BY_LETTER.C)).toBeChecked();
    await searchInput(allowDialog).fill('no-such-fixture-xyz');
    await expect(allowDialog.getByText('没有找到匹配的插件。', { exact: true })).toBeVisible();
    await expect(allowDialog.getByRole('button', { name: '全选当前列表', exact: true })).toBeDisabled();
    await expect(allowDialog.getByRole('button', { name: '取消全选当前列表', exact: true })).toBeDisabled();
    await allowDialog.getByRole('button', { name: '清空搜索', exact: true }).click();
    await expect(allowDialog.getByRole('checkbox')).toHaveCount(6);

    // Conflict-only filtered view disables both batch buttons.
    await searchInput(allowDialog).fill('plugin-b');
    await expect(allowDialog.getByRole('checkbox')).toHaveCount(1);
    await expect(allowDialog.getByRole('button', { name: '全选当前列表', exact: true })).toBeDisabled();
    await expect(allowDialog.getByRole('button', { name: '取消全选当前列表', exact: true })).toBeDisabled();
    await allowDialog.getByRole('button', { name: '清空搜索', exact: true }).click();

    // Filtered batch only modifies visible editable rows (A), preserving hidden C/E.
    await searchInput(allowDialog).fill('plugin-a');
    await allowDialog.getByRole('button', { name: '全选当前列表', exact: true }).click();
    await expect(allowDialog.getByText('找到 1 个 · 共选择 3 项', { exact: true })).toBeVisible();
    await allowDialog.getByRole('button', { name: '取消全选当前列表', exact: true }).click();
    await expect(allowDialog.getByText('找到 1 个 · 共选择 2 项', { exact: true })).toBeVisible();
    await allowDialog.getByRole('button', { name: '清空搜索', exact: true }).click();
    await expect(checkboxFor(allowDialog, PKG_BY_LETTER.C)).toBeChecked();
    await expect(checkboxFor(allowDialog, PKG_BY_LETTER.E)).toBeChecked();

    // Full-list batch skips conflicting B/F.
    await allowDialog.getByRole('button', { name: '全选当前列表', exact: true }).click();
    await expect(allowDialog.getByText('已选择 4 项', { exact: true })).toBeVisible();
    await expect(checkboxFor(allowDialog, PKG_BY_LETTER.B)).not.toBeChecked();
    await expect(checkboxFor(allowDialog, PKG_BY_LETTER.F)).not.toBeChecked();
    await allowDialog.getByRole('button', { name: '取消全选当前列表', exact: true }).click();
    await expect(allowDialog.getByText('已选择 0 项', { exact: true })).toBeVisible();

    // Cancel rolls back temporary edits with 0 preview requests.
    await allowDialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(dlg.getByText('白名单（2）', { exact: true })).toBeVisible();
    assert.equal(countIssued('/dsh-auto-update/scope/preview', 'POST'), previewsBeforeModal);

    // Confirm with no net change issues 0 preview requests.
    await manageBtn('白名单').click();
    await expect(checkboxFor(allowDialog, PKG_BY_LETTER.C)).toBeChecked();
    await expect(checkboxFor(allowDialog, PKG_BY_LETTER.E)).toBeChecked();
    await allowDialog.getByRole('button', { name: '确定', exact: true }).click();
    await sleep(200);
    assert.equal(countIssued('/dsh-auto-update/scope/preview', 'POST'), previewsBeforeModal);

    // Confirm with +A triggers exactly 1 preview request and writes draft only (not disk).
    await manageBtn('白名单').click();
    await checkboxFor(allowDialog, PKG_BY_LETTER.A).check();
    await allowDialog.getByRole('button', { name: '确定', exact: true }).click();
    await expect.poll(() => countIssued('/dsh-auto-update/scope/preview', 'POST'), { timeout: 15_000 }).toBe(previewsBeforeModal + 1);
    await waitForNoInFlight(15_000, 'B05 confirm preview did not settle');
    await expect(dlg.getByText('白名单（3）', { exact: true })).toBeVisible();
    assert.equal(countIssued('/dsh-auto-update/config', 'POST'), cfgBefore);
    assert.deepEqual(await host.readDiskConfig(), diskBefore);

    // Restore original draft (remove A, return to allowlist).
    await manageBtn('白名单').click();
    await checkboxFor(allowDialog, PKG_BY_LETTER.A).uncheck();
    await allowDialog.getByRole('button', { name: '确定', exact: true }).click();
    await expect(dlg.getByText('白名单（2）', { exact: true })).toBeVisible();
    await waitForNoInFlight(15_000, 'B05 restore preview did not settle');
    await applyScopeDraftInUi({ mode: 'allowlist' });
    await assertDirty(false);

    assert.equal(countIssued('/dsh-auto-update/config', 'POST'), cfgBefore);
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), 0);
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.deepEqual(registry.getQueriedPackages('b05-list-modal'), []);
    assert.deepEqual(pageErrors, []);
  });

  test('B06 verifies real-time preview consistency and ignores stale out-of-order responses without disk writes', async () => {
    test.setTimeout(90_000);
    assert.ok(state.b03, 'B03 must pass before B06.');
    registry.setPhase('b06-preview', { allowTarball100: false });

    const dlg = settingsDialog();
    const diskBefore = await host.readDiskConfig();
    const cfgBefore = countIssued('/dsh-auto-update/config', 'POST');

    let intercepted = false;
    let firstFetchedResolve;
    let releaseFirstResolve;
    let firstDoneResolve;
    const firstFetched = new Promise((resolve) => { firstFetchedResolve = resolve; });
    const releaseFirst = new Promise((resolve) => { releaseFirstResolve = resolve; });
    const firstDone = new Promise((resolve) => { firstDoneResolve = resolve; });
    const safetyTimer = setTimeout(() => releaseFirstResolve(), 15_000);

    const routePattern = '**/dsh-auto-update/scope/preview';
    const routeHandler = async (route) => {
      const req = route.request();
      let postMode = null;
      try {
        postMode = JSON.parse(req.postData() || '{}')?.updateScope?.mode ?? null;
      } catch {
        postMode = null;
      }
      if (!intercepted && req.method() === 'POST' && postMode === 'all') {
        intercepted = true;
        try {
          const realResp = await route.fetch();
          assert.equal(realResp.status(), 200);
          const realBody = await realResp.json();
          assert.equal(realBody.total, 6);
          assert.equal(realBody.included, 6);
          assert.equal(realBody.excluded, 0);
          firstFetchedResolve();
          await releaseFirst;
          await route.fulfill({ response: realResp }).catch(() => {});
        } catch {
          firstFetchedResolve();
          await route.continue().catch(() => {});
        } finally {
          firstDoneResolve();
        }
        return;
      }
      await route.continue();
    };

    expectedFailureRule = {
      pathname: '/dsh-auto-update/scope/preview',
      method: 'POST',
      allowedAbortOnly: true,
      maxCount: 1,
      used: 0,
    };
    await page.route(routePattern, routeHandler);
    try {
      await scopeModeSelect().selectOption('all');
      await withTimeout(firstFetched, 15_000, 'B06 did not intercept first real preview response');

      // Switch to enabled while real 'all' response is held.
      await scopeModeSelect().selectOption('enabled');
      await expect(dlg.getByText(/3 个参与检查 · 3 个跳过/)).toBeVisible({ timeout: 15_000 });

      // Release stale 'all' response and verify it cannot overwrite 'enabled'.
      releaseFirstResolve();
      await withTimeout(firstDone, 10_000, 'B06 delayed response did not finish');
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await waitForNoInFlight(15_000, 'B06 preview requests did not settle');

      await expect(scopeModeSelect()).toHaveValue('enabled');
      await expect(dlg.getByText(/3 个参与检查 · 3 个跳过/)).toBeVisible();
      await expect(dlg.getByText(/6 个参与检查 · 0 个跳过/)).toHaveCount(0);
    } finally {
      clearTimeout(safetyTimer);
      releaseFirstResolve();
      await page.unroute(routePattern, routeHandler).catch(() => {});
      expectedFailureRule = null;
    }

    await applyScopeDraftInUi({ mode: 'allowlist' });
    await expect(dlg.getByText(/2 个参与检查 · 4 个跳过/)).toBeVisible();
    await assertDirty(false);

    assert.deepEqual(await host.readDiskConfig(), diskBefore);
    assert.equal(countIssued('/dsh-auto-update/config', 'POST'), cfgBefore);
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), 0);
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.deepEqual(registry.getQueriedPackages('b06-preview'), []);
    assert.deepEqual(pageErrors, []);
  });

  test('B07 verifies dual unsaved notices, order-insensitive list dirty check, save persistence, and reload consistency', async () => {
    test.setTimeout(90_000);
    assert.ok(state.b03, 'B03 must pass before B07.');
    registry.setPhase('b07-save-reload', { allowTarball100: false });

    const dlg = settingsDialog();
    await assertDirty(false);

    // Changing draft shows both top and bottom notices; reverting clears both.
    await waitNextPreview(() => scopeModeSelect().selectOption('enabled'));
    await assertDirty(true);
    await waitNextPreview(() => scopeModeSelect().selectOption('allowlist'));
    await assertDirty(false);

    // Reordering list entries without membership change is not dirty and triggers 0 previews.
    const previewsBeforeReorder = countIssued('/dsh-auto-update/scope/preview', 'POST');
    await manageBtn('白名单').click();
    const allowDialog = listModal('白名单');
    await checkboxFor(allowDialog, PKG_BY_LETTER.C).uncheck();
    await checkboxFor(allowDialog, PKG_BY_LETTER.C).check();
    await allowDialog.getByRole('button', { name: '确定', exact: true }).click();
    await sleep(200);
    await assertDirty(false);
    assert.equal(countIssued('/dsh-auto-update/scope/preview', 'POST'), previewsBeforeReorder);

    // Save allowlist with includeEnabled:true, excludeEnabled:true, cooldownHours:null.
    await applyScopeDraftInUi({ mode: 'allowlist', includeEnabled: true, excludeEnabled: true });
    await assertDirty(true);
    const saved = await saveCurrentDraftAndVerify('B07');
    await expect(dlg.getByText('已保存', { exact: true })).toBeVisible();
    assert.equal(saved.cooldownHours, null);
    assert.equal(saved.updateScope.mode, 'allowlist');
    assert.equal(saved.updateScope.includeEnabled, true);
    assert.equal(saved.updateScope.excludeEnabled, true);

    const diskAfter = await host.readDiskConfig();
    assert.deepEqual(diskAfter, saved);

    const statusResp = await page.evaluate(async () => {
      const res = await fetch('/dsh-auto-update/status', { credentials: 'same-origin', cache: 'no-store' });
      return res.json();
    });
    await waitForNoInFlight(10_000, 'B07 status check did not settle');
    assert.deepEqual(statusResp.config, saved);

    // Reload browser page and verify persisted state matches.
    const statusBeforeReload = countCompleted('/dsh-auto-update/status', 'GET');
    const logBeforeReload = countCompleted('/dsh-auto-update/log', 'GET');
    const previewBeforeReload = countCompleted('/dsh-auto-update/scope/preview', 'POST');
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
    await openPluginSettingsPage(page, { pageErrors, consoleErrors, clientScripts, redact: redactSafe });
    await expect.poll(() => countCompleted('/dsh-auto-update/status', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(statusBeforeReload + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/log', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(logBeforeReload + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/scope/preview', 'POST'), { timeout: 15_000 }).toBeGreaterThanOrEqual(previewBeforeReload + 1);
    await waitForNoInFlight(15_000, 'B07 post-reload requests did not settle');

    await expect(scopeModeSelect()).toHaveValue('allowlist');
    await expect(dlg.getByText('白名单（2）', { exact: true })).toBeVisible();
    await expect(dlg.getByText('黑名单（2）', { exact: true })).toBeVisible();
    await expect(dlg.getByText(/2 个参与检查 · 4 个跳过/)).toBeVisible();
    await assertDirty(false);

    // Confirm retained switch preferences after reload.
    await waitNextPreview(() => scopeModeSelect().selectOption('enabled'));
    await expect(switchFor(/^白名单开关/)).toBeChecked();
    await expect(switchFor(/^黑名单开关/)).toBeChecked();
    await waitNextPreview(() => scopeModeSelect().selectOption('allowlist'));
    await assertDirty(false);

    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), 0);
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.deepEqual(registry.getQueriedPackages('b07-save-reload'), []);
    assert.deepEqual(pageErrors, []);
  });

  test('B08 verifies uninstalling a listed fixture, uninstalled indicator, modal cancel rollback, and same-version reinstall', async () => {
    test.setTimeout(180_000);
    assert.ok(state.b03, 'B03 must pass before B08.');
    const workDir = process.env.UI4B_WORK_DIR;
    const target = PKG_BY_LETTER.E;

    // Stop host, uninstall disabled allowlisted fixture E.
    registry.setPhase('b08-uninstall', { allowTarball100: false });
    await stopHostCleanly();
    await uninstallFixturePlugin({
      workDir,
      packageName: target,
      removeCommand,
      registryUrl: registry.url,
    });

    // Restart and verify uninstalled state in profile, preview, and modal.
    registry.setPhase('b08-after-uninstall', { allowTarball100: false });
    await startAndLoginHost();

    const profileAfterUninstall = await host.readDiskProfileState();
    assert.equal(profileAfterUninstall.installedVersions[target], null, 'Expected plugin-e uninstalled');
    assert.ok(!profileAfterUninstall.bundles.includes(target));
    for (const pkg of FIXTURE_PACKAGES) {
      if (pkg.name === target) continue;
      assert.equal(profileAfterUninstall.installedVersions[pkg.name], '1.0.0');
    }

    const previewAfterUninstall = await waitNextPreview(() => previewRefreshBtn().click());
    const body = previewAfterUninstall.json;
    assert.equal(body.total, 5);
    assert.equal(body.included, 1);
    assert.equal(body.excluded, 4);
    assert.deepEqual(body.uninstalled, [{ name: target, list: 'include', installed: false }]);

    const dlg = settingsDialog();
    await expect(dlg.getByText(/1 个参与检查 · 4 个跳过 · 1 个未安装/)).toBeVisible();
    await dlg.getByRole('button', { name: /查看插件详情/ }).click();
    await expect(dlg.getByText('未安装（1）', { exact: true })).toBeVisible();
    await expect(dlg.getByText('白名单 · 未安装', { exact: true })).toBeVisible();
    await dlg.getByRole('button', { name: /收起插件详情/ }).click();

    // Remove uninstalled item inside modal then Cancel -> must roll back.
    await manageBtn('白名单').click();
    const allowDialog = listModal('白名单');
    await expect(allowDialog.getByText('未安装（1）', { exact: true })).toBeVisible();
    await allowDialog.getByRole('button', { name: `移除未安装插件 ${target}`, exact: true }).click();
    await expect(allowDialog.getByText(target)).toHaveCount(0);
    await expect(allowDialog.getByText('已选择 1 项', { exact: true })).toBeVisible();
    await expect(dlg.getByText('白名单（2）', { exact: true })).toBeVisible();
    await assertDirty(false);
    await allowDialog.getByRole('button', { name: '取消', exact: true }).click();

    await manageBtn('白名单').click();
    await expect(allowDialog.getByText('未安装（1）', { exact: true })).toBeVisible();
    await expect(allowDialog.getByText(target, { exact: true })).toBeVisible();
    await allowDialog.getByRole('button', { name: '取消', exact: true }).click();

    // Stop host, reinstall ONLY plugin-e@1.0.0 from loopback registry, then disable tarball downloads again.
    await stopHostCleanly();
    registry.setPhase('b08-reinstall', {
      allowTarball100: true,
      allowedTarball100Packages: [target],
    });
    try {
      await reinstallFixturePlugin({
        workDir,
        packageName: target,
        version: '1.0.0',
        registryUrl: registry.url,
      });
    } finally {
      registry.setPhase('b08-after-reinstall', { allowTarball100: false });
    }

    assert.deepEqual(registry.getQueriedPackages('b08-reinstall'), [target]);
    const reinstallDownloads = registry.getTarballDownloads('b08-reinstall');
    assert.ok(reinstallDownloads.length >= 1, 'Expected at least 1 tarball download of plugin-e@1.0.0 during B08 reinstall');
    for (const dl of reinstallDownloads) {
      assert.equal(dl.packageName, target);
      assert.equal(dl.version, '1.0.0');
      assert.equal(Boolean(dl.violation), false);
    }

    // Restart and confirm matrix restored and retained allowlist entry active again.
    await startAndLoginHost();
    await verifyProfileUnchanged();
    const previewAfterReinstall = await waitNextPreview(() => previewRefreshBtn().click());
    assert.equal(previewAfterReinstall.json.total, 6);
    assert.equal(previewAfterReinstall.json.included, 2);
    assert.equal(previewAfterReinstall.json.excluded, 4);
    assert.deepEqual(previewAfterReinstall.json.uninstalled, []);
    await expect(dlg.getByText(/2 个参与检查 · 4 个跳过/)).toBeVisible();
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), 0);
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.deepEqual(registry.getViolations(), []);
    assert.deepEqual(pageErrors, []);
  });

  test('B09 verifies real check-only runs for all seven combinations and empty allowlist without installing', async () => {
    test.setTimeout(240_000);
    assert.ok(state.b03, 'B03 must pass before B09.');

    const dlg = settingsDialog();
    const rounds = [
      ...SCOPE_MATRIX.map((row) => ({
        id: row.id,
        mode: row.mode,
        includeEnabled: row.includeEnabled,
        excludeEnabled: row.excludeEnabled,
        expectedLetters: row.expectedLetters,
        emptyAllowlist: false,
      })),
      {
        id: 'allowlist-empty',
        mode: 'allowlist',
        includeEnabled: true,
        excludeEnabled: false,
        expectedLetters: '',
        emptyAllowlist: true,
      },
    ];

    for (const round of rounds) {
      const prepPhase = `b09-prep-${round.id}`;
      const checkPhase = `b09-check-${round.id}`;
      const postPhase = `b09-post-${round.id}`;
      registry.setPhase(prepPhase, { allowTarball100: false });

      if (round.emptyAllowlist) {
        await manageBtn('白名单').click();
        const allowDialog = listModal('白名单');
        await allowDialog.getByRole('button', { name: '取消全选当前列表', exact: true }).click();
        await allowDialog.getByRole('button', { name: '确定', exact: true }).click();
        await expect(dlg.getByText('白名单（0）', { exact: true })).toBeVisible();
        await waitForNoInFlight(15_000, 'B09 empty allowlist preview did not settle');
        await applyScopeDraftInUi({ mode: 'allowlist' });
        await expect(dlg.getByText(/白名单为空，当前不会检查任何插件/)).toBeVisible();
      } else {
        await applyScopeDraftInUi({
          mode: round.mode,
          includeEnabled: round.mode === 'enabled' ? round.includeEnabled : undefined,
          excludeEnabled: round.mode === 'enabled' ? round.excludeEnabled : undefined,
        });
      }

      if ((await dlg.locator('[data-unsaved-notice="top"]').count()) > 0) {
        await saveCurrentDraftAndVerify(`B09-${round.id}`);
      } else {
        await waitForNoInFlight(15_000, `B09-${round.id} prep did not settle`);
      }

      const diskBefore = await host.readDiskConfig();
      assert.equal(diskBefore.enabled, false, `B09 ${round.id} enabled must be false`);
      assert.equal(diskBefore.autoApply, false, `B09 ${round.id} autoApply must be false`);
      assert.equal(diskBefore.updateScope.mode, round.mode, `B09 ${round.id} mode mismatch`);

      const statusBeforeObj = await page.evaluate(async () => {
        const res = await fetch('/dsh-auto-update/status', { credentials: 'same-origin', cache: 'no-store' });
        return res.json();
      });
      assert.equal(statusBeforeObj.config.enabled, false);
      assert.equal(statusBeforeObj.config.autoApply, false);
      assert.equal(statusBeforeObj.running, false);
      assert.equal(statusBeforeObj.fix.running, false);
      await waitForNoInFlight(10_000, `B09-${round.id} pre-run status did not settle`);

      const checkedLogsBefore = (await host.readHostLogEntries()).filter((e) => e.event === 'checked').length;
      const runIssuedBefore = countIssued('/dsh-auto-update/run', 'POST');
      const runCompletedBefore = countCompleted('/dsh-auto-update/run', 'POST');
      const statusBeforeRun = countCompleted('/dsh-auto-update/status', 'GET');
      const logBeforeRun = countCompleted('/dsh-auto-update/log', 'GET');
      const previewBeforeRun = countCompleted('/dsh-auto-update/scope/preview', 'POST');

      assert.deepEqual(registry.getQueriedPackages(prepPhase), [], `Unexpected query during ${prepPhase}`);

      registry.setPhase(checkPhase, { allowTarball100: false });
      runBoundaryCrossed = false;
      onRunResponseBoundary = () => {
        runBoundaryCrossed = true;
        registry.setPhase(postPhase, { allowTarball100: false });
      };

      await runBtn().click();
      await expect.poll(() => countCompleted('/dsh-auto-update/run', 'POST'), { timeout: 60_000 }).toBe(runCompletedBefore + 1);
      assert.equal(runBoundaryCrossed, true, `B09 ${round.id} missed /run boundary transition`);
      const runRecord = latestCompleted('/dsh-auto-update/run', 'POST');
      assert.ok(runRecord && runRecord.status === 200 && runRecord.json, `B09 ${round.id} invalid /run response`);
      const runBody = runRecord.json;

      const expectedNames = lettersToSortedNames(round.expectedLetters);
      const expectedEligible = expectedNames.length;
      const expectedExcluded = 6 - expectedEligible;

      if (round.emptyAllowlist) {
        await expect(dlg.getByText(`当前更新范围（allowlist）内没有需要检查的插件（已跳过 ${expectedExcluded} 个）`, { exact: true })).toBeVisible();
        await expect(dlg.getByText('出错了', { exact: true })).toHaveCount(0);
      } else {
        await expect(dlg.getByText(`检查 ${expectedEligible} 个，发现 ${expectedEligible} 个可更新（只检查，不安装）`, { exact: true })).toBeVisible();
      }

      await expect.poll(() => countCompleted('/dsh-auto-update/status', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(statusBeforeRun + 1);
      await expect.poll(() => countCompleted('/dsh-auto-update/log', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(logBeforeRun + 1);
      await expect.poll(() => countCompleted('/dsh-auto-update/scope/preview', 'POST'), { timeout: 15_000 }).toBeGreaterThanOrEqual(previewBeforeRun + 1);
      await waitForNoInFlight(15_000, `B09-${round.id} post-run refreshes did not settle`);
      await expect(runBtn()).toBeEnabled();
      await expect(saveBtn()).toBeEnabled();

      assert.equal(runBody.ok, true);
      assert.equal(runBody.error, null);
      assert.equal(runBody.skipped, null);
      assert.equal(runBody.result.source, 'pluginManager');
      assert.equal(runBody.result.checked, expectedEligible);
      assert.equal(runBody.result.updatable, expectedEligible);
      assert.deepEqual(runBody.result.scope, { mode: round.mode, eligible: expectedEligible, excluded: expectedExcluded });
      assert.deepEqual(runBody.result.applied, []);
      assert.deepEqual(runBody.result.failed, []);
      const skippedNames = (runBody.result.skipped || []).map((item) => item.name).sort();
      assert.deepEqual(skippedNames, expectedNames);
      for (const item of runBody.result.skipped || []) {
        assert.equal(item.reason, 'autoApply=false');
      }

      const logEntries = await host.readHostLogEntries();
      const checkedLogs = logEntries.filter((e) => e.event === 'checked');
      assert.equal(checkedLogs.length, checkedLogsBefore + 1, `B09 ${round.id} expected +1 checked log`);
      const latestChecked = checkedLogs.at(-1);
      assert.equal(latestChecked.data?.checked, expectedEligible);
      assert.equal(latestChecked.data?.updatable, expectedEligible);
      assert.equal(latestChecked.data?.applied, 0);
      assert.equal(latestChecked.data?.failed, 0);
      assert.equal(logEntries.filter((e) => e.event === 'native-list-failed').length, 0);
      assert.equal(logEntries.filter((e) => e.event === 'fix-start').length, 0);
      assert.equal(logEntries.filter((e) => e.event === 'updated').length, 0);

      assert.equal(countIssued('/dsh-auto-update/run', 'POST'), runIssuedBefore + 1);
      assert.deepEqual(registry.getQueriedPackages(checkPhase), expectedNames, `B09 ${round.id} check queries mismatch`);
      assert.deepEqual(registry.getQueriedPackages(postPhase), [], `B09 ${round.id} post-check must be quiet`);
      assert.deepEqual(registry.getTarballDownloads(checkPhase), []);
      assert.deepEqual(registry.getTarballDownloads(postPhase), []);
      assert.deepEqual(registry.getViolations(), []);
      await verifyProfileUnchanged();
    }

    // Restore allowlist C/E + B/F and save.
    registry.setPhase('b09-restore', { allowTarball100: false });
    await manageBtn('白名单').click();
    const allowDialog = listModal('白名单');
    await checkboxFor(allowDialog, PKG_BY_LETTER.C).check();
    await checkboxFor(allowDialog, PKG_BY_LETTER.E).check();
    await allowDialog.getByRole('button', { name: '确定', exact: true }).click();
    await waitForNoInFlight(15_000, 'B09 restore preview did not settle');
    await expect(dlg.getByText('白名单（2）', { exact: true })).toBeVisible();
    await saveCurrentDraftAndVerify('B09-restore');
    assert.deepEqual(registry.getQueriedPackages('b09-restore'), []);
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.deepEqual(pageErrors, []);
  });

  test('B10 verifies unsaved save-and-check confirmation, cancel, single save-then-run, and real disk write failure', async () => {
    test.setTimeout(120_000);
    assert.ok(state.b03, 'B03 must pass before B10.');

    const dlg = settingsDialog();
    const cfgBefore = countIssued('/dsh-auto-update/config', 'POST');
    const runBefore = countIssued('/dsh-auto-update/run', 'POST');

    // Part 1: Unsaved change -> confirm dialog -> Cancel (0 /config, 0 /run).
    registry.setPhase('b10-cancel', { allowTarball100: false });
    await applyScopeDraftInUi({ mode: 'blocklist' });
    await assertDirty(true);
    await runBtn().click();
    const confirm = confirmModal();
    await expect(confirm).toBeVisible();
    await expect(confirm.getByText('排除黑名单插件', { exact: true })).toBeVisible();
    await expect(confirm.getByText('4 个插件', { exact: true })).toBeVisible();
    await expect(confirm.getByText('只检查，不安装', { exact: true })).toBeVisible();
    await captureEvidenceScreenshot(page, confirm, 'B-S04-save-confirm.png');
    await confirm.getByRole('button', { name: '取消', exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await assertDirty(true);
    assert.equal(countIssued('/dsh-auto-update/config', 'POST'), cfgBefore);
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), runBefore);
    assert.deepEqual(registry.getQueriedPackages('b10-cancel'), []);

    // Part 2: Confirm Save & Check -> 1 /config then 1 /run using new blocklist scope (ACDE).
    registry.setPhase('b10-save-and-run', { allowTarball100: false });
    runBoundaryCrossed = false;
    onRunResponseBoundary = () => {
      runBoundaryCrossed = true;
      registry.setPhase('b10-post-run', { allowTarball100: false });
    };
    const cfgCompBefore = countCompleted('/dsh-auto-update/config', 'POST');
    const runCompBefore = countCompleted('/dsh-auto-update/run', 'POST');
    const statusBefore = countCompleted('/dsh-auto-update/status', 'GET');
    const logBefore = countCompleted('/dsh-auto-update/log', 'GET');
    const previewBefore = countCompleted('/dsh-auto-update/scope/preview', 'POST');

    await runBtn().click();
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: '保存并检查', exact: true }).click();
    await expect.poll(() => countCompleted('/dsh-auto-update/config', 'POST'), { timeout: 15_000 }).toBe(cfgCompBefore + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/run', 'POST'), { timeout: 60_000 }).toBe(runCompBefore + 1);
    assert.equal(runBoundaryCrossed, true);

    const cfgRec = latestCompleted('/dsh-auto-update/config', 'POST');
    const runRec = latestCompleted('/dsh-auto-update/run', 'POST');
    assert.ok(cfgRec.seq < runRec.seq, 'Expected POST /config to be issued before POST /run');
    assert.equal(countIssued('/dsh-auto-update/config', 'POST'), cfgBefore + 1);
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), runBefore + 1);
    await expect(dlg.getByText('已保存；检查 4 个，发现 4 个可更新（只检查，不安装）', { exact: true })).toBeVisible();
    await expect.poll(() => countCompleted('/dsh-auto-update/status', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(statusBefore + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/log', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(logBefore + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/scope/preview', 'POST'), { timeout: 15_000 }).toBeGreaterThanOrEqual(previewBefore + 1);
    await waitForNoInFlight(15_000, 'B10 save-and-run post requests did not settle');
    await assertDirty(false);
    assert.equal((await host.readDiskConfig()).updateScope.mode, 'blocklist');
    assert.deepEqual(registry.getQueriedPackages('b10-save-and-run'), lettersToSortedNames('ACDE'));
    assert.deepEqual(registry.getQueriedPackages('b10-post-run'), []);

    // Part 3: Real save failure via read-only auto-update dir (0555) -> HTTP 500, 0 /run issued.
    registry.setPhase('b10-save-fail', { allowTarball100: false });
    const autoUpdateDir = path.join(host.dshHome, 'auto-update');
    await applyScopeDraftInUi({ mode: 'allowlist' });
    await assertDirty(true);

    const cfgBeforeFail = countIssued('/dsh-auto-update/config', 'POST');
    const runBeforeFail = countIssued('/dsh-auto-update/run', 'POST');
    expectedFailureRule = {
      pathname: '/dsh-auto-update/config',
      method: 'POST',
      allowedStatus: 500,
      maxCount: 1,
      used: 0,
    };
    await chmod(autoUpdateDir, 0o555);
    try {
      await runBtn().click();
      await expect(confirm).toBeVisible();
      await confirm.getByRole('button', { name: '保存并检查', exact: true }).click();
      await expect(dlg.getByText(/保存失败：写入设置文件失败/)).toBeVisible({ timeout: 15_000 });
      await waitForNoInFlight(15_000, 'B10 failed save did not settle');
      assert.equal(expectedFailureRule.used, 1, 'Expected real HTTP 500 from POST /config');
      assert.equal(countIssued('/dsh-auto-update/config', 'POST'), cfgBeforeFail + 1);
      assert.equal(countIssued('/dsh-auto-update/run', 'POST'), runBeforeFail, 'Save failure must not start /run');
      await assertDirty(true);
      assert.equal((await host.readDiskConfig()).updateScope.mode, 'blocklist');
      assert.deepEqual(registry.getQueriedPackages('b10-save-fail'), []);
    } finally {
      expectedFailureRule = null;
      await chmod(autoUpdateDir, 0o755);
    }

    // Confirm saving recovers cleanly once directory is writable again.
    await saveCurrentDraftAndVerify('B10-recover-allowlist');
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.deepEqual(pageErrors, []);
  });

  test('B11 verifies configuration persistence across reload and full isolated DSH Web host restart with zero automatic checks', async () => {
    test.setTimeout(150_000);
    assert.ok(state.b03, 'B03 must pass before B11.');
    registry.setPhase('b11-persist', { allowTarball100: false });

    const dlg = settingsDialog();
    await applyScopeDraftInUi({ mode: 'blocklist', includeEnabled: true, excludeEnabled: false });
    const saved = await saveCurrentDraftAndVerify('B11-save');
    assert.equal(saved.cooldownHours, null);
    assert.equal(saved.updateScope.mode, 'blocklist');
    assert.equal(saved.updateScope.includeEnabled, true);
    assert.equal(saved.updateScope.excludeEnabled, false);

    const checkedLogsBefore = (await host.readHostLogEntries()).filter((e) => e.event === 'checked').length;
    const runIssuedBefore = countIssued('/dsh-auto-update/run', 'POST');

    // Reload browser page.
    const statusBeforeReload = countCompleted('/dsh-auto-update/status', 'GET');
    const logBeforeReload = countCompleted('/dsh-auto-update/log', 'GET');
    const previewBeforeReload = countCompleted('/dsh-auto-update/scope/preview', 'POST');
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
    await openPluginSettingsPage(page, { pageErrors, consoleErrors, clientScripts, redact: redactSafe });
    await expect.poll(() => countCompleted('/dsh-auto-update/status', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(statusBeforeReload + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/log', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(logBeforeReload + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/scope/preview', 'POST'), { timeout: 15_000 }).toBeGreaterThanOrEqual(previewBeforeReload + 1);
    await waitForNoInFlight(15_000, 'B11 reload did not settle');
    await expect(scopeModeSelect()).toHaveValue('blocklist');
    await expect(dlg.getByText(/4 个参与检查 · 2 个跳过/)).toBeVisible();
    await assertDirty(false);

    // Full isolated DSH Web host restart.
    const oldPid = host.pid;
    await stopHostCleanly();
    registry.setPhase('b11-after-restart', { allowTarball100: false });
    await startAndLoginHost();
    assert.ok(host.pid && host.pid !== oldPid, `Expected new DSH Web PID after restart (old=${oldPid}, new=${host.pid})`);

    const diskAfter = await host.readDiskConfig();
    assert.deepEqual(diskAfter, saved);
    const statusAfter = await page.evaluate(async () => {
      const res = await fetch('/dsh-auto-update/status', { credentials: 'same-origin', cache: 'no-store' });
      return res.json();
    });
    await waitForNoInFlight(10_000, 'B11 post-restart status did not settle');
    assert.deepEqual(statusAfter.config, saved);

    await expect(scopeModeSelect()).toHaveValue('blocklist');
    await expect(dlg.getByText('白名单（2）', { exact: true })).toBeVisible();
    await expect(dlg.getByText('黑名单（2）', { exact: true })).toBeVisible();
    await expect(dlg.getByText(/4 个参与检查 · 2 个跳过/)).toBeVisible();
    await assertDirty(false);

    // Verify retained switch preferences survived restart.
    await waitNextPreview(() => scopeModeSelect().selectOption('enabled'));
    await expect(switchFor(/^白名单开关/)).toBeChecked();
    await expect(switchFor(/^黑名单开关/)).not.toBeChecked();
    await waitNextPreview(() => scopeModeSelect().selectOption('blocklist'));
    await assertDirty(false);

    await verifyProfileUnchanged();
    assert.equal((await host.readHostLogEntries()).filter((e) => e.event === 'checked').length, checkedLogsBefore);
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), runIssuedBefore);
    assert.deepEqual(registry.getQueriedPackages('b11-persist'), []);
    assert.deepEqual(registry.getQueriedPackages('b11-after-restart'), []);
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.deepEqual(pageErrors, []);
  });

  test('B12 verifies real theme switching, narrow viewport, modal focus loop, and real preview error retry spacing', async () => {
    test.setTimeout(120_000);
    assert.ok(state.b03, 'B03 must pass before B12.');
    registry.setPhase('b12-ui', { allowTarball100: false });

    const dlg = settingsDialog();

    // 1. Real theme switching (emulateMedia first; fallback to real DSH General/Appearance toggle).
    const readBgColors = () => page.evaluate(() => {
      const settings = document.querySelector('[role="dialog"][data-shortcut-modal="settings"]');
      return {
        dialogBg: settings ? getComputedStyle(settings).backgroundColor : null,
        bodyBg: getComputedStyle(document.body).backgroundColor,
      };
    });
    const waitTwoFrames = () =>
      page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    await page.emulateMedia({ colorScheme: 'dark' });
    await waitTwoFrames();
    const darkColors = await readBgColors();
    await page.emulateMedia({ colorScheme: 'light' });
    await waitTwoFrames();
    const lightColors = await readBgColors();

    let themeSwitched = darkColors.dialogBg !== lightColors.dialogBg || darkColors.bodyBg !== lightColors.bodyBg;
    if (!themeSwitched) {
      const generalBtn = await firstVisible(dlg.getByRole('button', { name: RE_GENERAL_NAV }));
      if (generalBtn) {
        await generalBtn.click();
        await waitTwoFrames();
        const lightRadio = await firstVisible(
          dlg.getByRole('radio', { name: /浅色|Light/i }).or(dlg.getByRole('button', { name: /浅色|Light/i })),
        );
        const darkRadio = await firstVisible(
          dlg.getByRole('radio', { name: /深色|Dark/i }).or(dlg.getByRole('button', { name: /深色|Dark/i })),
        );
        if (lightRadio && darkRadio) {
          await lightRadio.click();
          await waitTwoFrames();
          const switchedLight = await readBgColors();
          await darkRadio.click();
          await waitTwoFrames();
          const switchedDark = await readBgColors();
          themeSwitched = switchedLight.dialogBg !== switchedDark.dialogBg || switchedLight.bodyBg !== switchedDark.bodyBg;
        } else {
          const selects = dlg.locator('select');
          const selectCount = await selects.count().catch(() => 0);
          for (let i = 0; i < selectCount; i += 1) {
            const sel = selects.nth(i);
            if (!(await sel.isVisible().catch(() => false))) continue;
            const opts = await sel.locator('option').evaluateAll((nodes) =>
              nodes.map((node) => ({ value: node.value, label: (node.textContent || '').trim() })),
            );
            const lightOpt = opts.find((o) => /浅色|Light/i.test(o.label));
            const darkOpt = opts.find((o) => /深色|Dark/i.test(o.label));
            if (lightOpt && darkOpt) {
              await sel.selectOption(lightOpt.value);
              await waitTwoFrames();
              const switchedLight = await readBgColors();
              await sel.selectOption(darkOpt.value);
              await waitTwoFrames();
              const switchedDark = await readBgColors();
              themeSwitched = switchedLight.dialogBg !== switchedDark.dialogBg || switchedLight.bodyBg !== switchedDark.bodyBg;
              break;
            }
          }
        }
        const pluginBtn = await waitForVisibleIn(dlg, 'button', RE_PLUGIN_ENTRY, 10_000);
        if (pluginBtn) await pluginBtn.click();
        await expect(dlg.getByText('更新范围', { exact: true })).toBeVisible({ timeout: 10_000 });
      }
    }
    await page.emulateMedia({ colorScheme: 'dark' });
    await waitTwoFrames();
    assert.ok(
      themeSwitched,
      `[BLOCKED:theme-switch] Neither emulateMedia nor real DSH theme toggle changed computed background color (dark=${JSON.stringify(darkColors)}, light=${JSON.stringify(lightColors)}).`,
    );

    // 2. Narrow viewport (480x720): no abnormal horizontal overflow, reachable actions, scrollable modal list.
    await page.setViewportSize({ width: 480, height: 720 });
    try {
      await waitTwoFrames();
      const overflowInfo = await page.evaluate(() => {
        const settings = document.querySelector('[role="dialog"][data-shortcut-modal="settings"]');
        return {
          docScroll: document.documentElement.scrollWidth,
          winInner: window.innerWidth,
          dlgScroll: settings ? settings.scrollWidth : 0,
          dlgClient: settings ? settings.clientWidth : 0,
        };
      });
      assert.ok(overflowInfo.docScroll <= overflowInfo.winInner + 1, `Horizontal overflow on narrow viewport: ${JSON.stringify(overflowInfo)}`);
      assert.ok(overflowInfo.dlgScroll <= overflowInfo.dlgClient + 1, `Horizontal overflow in settings dialog: ${JSON.stringify(overflowInfo)}`);

      for (const control of [manageBtn('白名单'), saveBtn(), runBtn()]) {
        await control.scrollIntoViewIfNeeded();
        await expect(control).toBeVisible();
        const box = await control.boundingBox();
        assert.ok(box && box.x >= -1 && box.x + box.width <= 481, 'Control exceeds narrow viewport width');
      }

      await manageBtn('白名单').click();
      const narrowListModal = listModal('白名单');
      await expect(narrowListModal).toBeVisible();
      const modalOverflow = await narrowListModal.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
      assert.ok(modalOverflow.scroll <= modalOverflow.client + 1, `Narrow modal overflow: ${JSON.stringify(modalOverflow)}`);
      await checkboxFor(narrowListModal, PKG_BY_LETTER.F).scrollIntoViewIfNeeded();
      await expect(checkboxFor(narrowListModal, PKG_BY_LETTER.F)).toBeVisible();
      await narrowListModal.getByRole('button', { name: '取消', exact: true }).click();
      await expect(narrowListModal).toHaveCount(0);

      await dlg.getByText('更新范围', { exact: true }).scrollIntoViewIfNeeded();
      await captureEvidenceScreenshot(page, dlg, 'B-S05-narrow-viewport.png');
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 });
      await waitTwoFrames();
    }

    // 3. Modals: backdrop keeps open, bidirectional Tab/Shift+Tab loop, close & Escape focus restoration.
    const verifyModalFocus = async ({ kind, trigger, getModal, initialFocus, expectedConflictSkip }) => {
      await trigger.scrollIntoViewIfNeeded();
      await trigger.focus();
      await page.keyboard.press('Enter');
      const modal = getModal();
      await expect(modal).toBeVisible();
      await expect(initialFocus(modal)).toBeFocused();

      // Click backdrop strictly inside the modal's own backdrop element and outside the modal card.
      const backdropBox = await modal.locator('..').boundingBox();
      const box = await modal.boundingBox();
      assert.ok(backdropBox && box, `Expected backdrop and card bounds for ${kind} modal`);
      const clickX = backdropBox.x + 4;
      const clickY = backdropBox.y + 4;
      assert.ok(clickX < box.x || clickY < box.y, `Expected clickable backdrop corner outside ${kind} modal card`);
      await page.mouse.click(clickX, clickY);
      await expect(modal).toBeVisible();
      await page.keyboard.press('Shift+Tab');
      const insideAfterBackdrop = await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]:not([data-shortcut-modal="settings"])')));
      assert.equal(insideAfterBackdrop, true, `${kind} modal lost focus trap after backdrop click`);

      // Bidirectional wrap check.
      await initialFocus(modal).focus();
      await page.keyboard.press('Shift+Tab');
      await expect(modal.getByRole('button', { name: '关闭', exact: true })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(initialFocus(modal)).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Shift+Tab');
      const lastLabel = kind === 'list' ? '确定' : '保存并检查';
      await expect(modal.getByRole('button', { name: lastLabel, exact: true })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(modal.getByRole('button', { name: '关闭', exact: true })).toBeFocused();

      if (expectedConflictSkip) {
        const visited = [];
        for (let i = 0; i < 12; i += 1) {
          await page.keyboard.press('Tab');
          visited.push(await page.evaluate(() => ({
            label: document.activeElement?.getAttribute('aria-label') || '',
            disabled: Boolean(document.activeElement?.matches(':disabled')),
          })));
        }
        assert.ok(visited.every((v) => !v.disabled), 'Tab loop must skip disabled controls');
        assert.ok(!visited.some((v) => v.label.includes(PKG_BY_LETTER.B) || v.label.includes(PKG_BY_LETTER.F)), 'Tab loop must skip conflicting rows');
      }

      // Close button restores focus.
      await modal.getByRole('button', { name: '关闭', exact: true }).click();
      await expect(modal).toHaveCount(0);
      await expect(trigger).toBeFocused();

      // Escape closes child modal, restores focus, and outer SETTINGS_DIALOG MUST stay open.
      await trigger.click();
      await expect(modal).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(modal).toHaveCount(0);
      const outerVisible = await dlg.isVisible().catch(() => false);
      assert.equal(outerVisible, true, `[HOST-COMPAT] Escape in ${kind} modal also closed outer SETTINGS_DIALOG`);
      await expect(trigger).toBeFocused();
    };

    await verifyModalFocus({
      kind: 'list',
      trigger: manageBtn('白名单'),
      getModal: () => listModal('白名单'),
      initialFocus: (m) => searchInput(m),
      expectedConflictSkip: true,
    });

    // Make draft temporarily dirty so clicking 立即检查 opens confirmation modal.
    await waitNextPreview(() => scopeModeSelect().selectOption('enabled'));
    try {
      await verifyModalFocus({
        kind: 'confirmation',
        trigger: runBtn(),
        getModal: () => confirmModal(),
        initialFocus: (m) => m.getByRole('button', { name: '取消', exact: true }),
        expectedConflictSkip: false,
      });
    } finally {
      await waitNextPreview(() => scopeModeSelect().selectOption('blocklist'));
    }

    // 4. Real preview error & retry spacing via brief context.setOffline(true) (zero forged responses).
    expectedFailureRule = {
      pathname: '/dsh-auto-update/scope/preview',
      method: 'POST',
      allowedNetworkFail: true,
      maxCount: 1,
      used: 0,
    };
    const errorNoticeText = dlg.getByText(/^更新范围预览失败：/);
    try {
      await context.setOffline(true);
      await previewRefreshBtn().click();
      await expect(errorNoticeText).toBeVisible({ timeout: 10_000 });
    } finally {
      await context.setOffline(false);
    }
    await waitForNoInFlight(10_000, 'B12 offline preview failure did not settle');
    const usedOfflineFailure = expectedFailureRule.used;
    expectedFailureRule = null;
    assert.equal(usedOfflineFailure, 1, 'Expected exactly 1 real offline failure for POST /scope/preview');

    const spacing = await errorNoticeText.evaluate((el) => {
      const container = el.parentElement;
      const retryBtn = container ? Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '重新加载') : null;
      const retryWrap = retryBtn ? retryBtn.parentElement : null;
      return {
        marginTop: container ? getComputedStyle(container).marginTop : null,
        marginBottom: container ? getComputedStyle(container).marginBottom : null,
        retryMarginTop: retryWrap ? getComputedStyle(retryWrap).marginTop : null,
      };
    });
    assert.deepEqual(spacing, { marginTop: '8px', marginBottom: '12px', retryMarginTop: '8px' });

    const recoveryPreview = await waitNextPreview(() => dlg.getByRole('button', { name: '重新加载', exact: true }).click());
    assert.equal(recoveryPreview.status, 200);
    await expect(errorNoticeText).toHaveCount(0);
    await expect(dlg.getByText(/4 个参与检查 · 2 个跳过/)).toBeVisible();

    // Final global invariants across the entire UI-4B-2 run.
    for (const fileName of SCREENSHOT_FILES) {
      const info = await stat(path.join(process.env.UI4B_SCREENSHOTS, fileName));
      assert.ok(info.isFile() && info.size > 0, `Missing or empty evidence screenshot: ${fileName}`);
    }
    assert.deepEqual(registry.getViolations(), []);
    assert.deepEqual(registry.getUnexpectedQueries(), []);
    assert.deepEqual(registry.getTarballDownloadsExcept(['b08-reinstall']), []);
    assert.equal(countIssued('/dsh-auto-update/fix', 'POST'), 0);
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.equal(countInFlight(), 0, `Unexpected in-flight API requests: ${inFlightApiDetails()}`);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(
      consoleErrors.filter((msg) => !/Failed to load resource|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_ABORTED/.test(msg)),
      [],
      `Unexpected console errors: ${redactSafe(JSON.stringify(consoleErrors))}`,
    );
  });
});
