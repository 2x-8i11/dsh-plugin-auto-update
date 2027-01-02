import { test, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  FIXTURE_PACKAGES,
  assertHostedCiRunner,
  createFixtureRegistry,
} from './fixture-registry.mjs';
import {
  PINNED_DSH_VERSION,
  PRODUCT_PKG_NAME,
  UI4C_U09_INITIAL_CONFIG,
  UI4C_U10_INITIAL_CONFIG,
  redactSecrets,
  startDshWeb,
  writeIsolatedAutoUpdateConfig,
  writeIsolatedAutoUpdateState,
} from './dsh-web.mjs';

test.use({
  browserName: 'chromium',
  headless: true,
  locale: 'zh-CN',
  viewport: { width: 1440, height: 900 },
  ...(process.env.UI4C_CHROMIUM_PATH
    ? { launchOptions: { executablePath: process.env.UI4C_CHROMIUM_PATH } }
    : {}),
});

const NAV_PHASE = Object.freeze({
  HOST_NOT_READY: 'host-not-ready',
  SETTINGS_NOT_OPENED: 'settings-not-opened',
  PLUGIN_ENTRY_MISSING: 'plugin-entry-missing',
  PANEL_NOT_MOUNTED: 'panel-not-mounted',
});

const ONBOARDING_CANDIDATE_DIALOGS = '[role="dialog"]:not([data-shortcut-modal="settings"])';
const SETTINGS_DIALOG = '[role="dialog"][data-shortcut-modal="settings"]';
const OK_APPLICATIONS = new Set(['applied', 'restart-required', 'overridden']);

const RE_SETTINGS = /^(设置|Settings)$/i;
const RE_SETTINGS_MENU = /^(设置|Settings)(?:\s|$)/i;
const RE_ACCOUNT_MENU = /^(账号菜单|Account menu)$/i;
const RE_CONTINUE = /^(继续|Continue)$/i;
const RE_CLOSE = /^(关闭|Close)$/i;
const RE_CONFIG_LATER = /^(稍后配置|Configure later)$/i;
const RE_PLUGIN_ENTRY = /^(插件自动更新|Plugin auto update)$/i;

const PKG_BY_LETTER = Object.freeze({
  A: '@dsh-ci-fixture/plugin-a',
  B: '@dsh-ci-fixture/plugin-b',
  C: '@dsh-ci-fixture/plugin-c',
  D: '@dsh-ci-fixture/plugin-d',
  E: '@dsh-ci-fixture/plugin-e',
  F: '@dsh-ci-fixture/plugin-f',
});

// Hardcoded UI-4C expectation constants (never computed from product code).
const ELIGIBLE_ACE = Object.freeze([
  PKG_BY_LETTER.A,
  PKG_BY_LETTER.C,
  PKG_BY_LETTER.E,
]);
const EXCLUDED_BDF = Object.freeze([
  PKG_BY_LETTER.B,
  PKG_BY_LETTER.D,
  PKG_BY_LETTER.F,
]);
const IN_USE_SEED_NAMES = Object.freeze([
  PKG_BY_LETTER.A, // eligible + enabled -> MUST be disabled, updated, restored
  PKG_BY_LETTER.B, // excluded (blocklist) + enabled -> MUST NOT be touched
  PKG_BY_LETTER.D, // excluded + disabled -> MUST NOT be touched
  PKG_BY_LETTER.E, // eligible (allowlist) + disabled -> MUST NOT be disabled/restored, MUST be updated
]);
const EXPECTED_ENABLED_MAP = Object.freeze({
  [PKG_BY_LETTER.A]: true,
  [PKG_BY_LETTER.B]: true,
  [PKG_BY_LETTER.C]: true,
  [PKG_BY_LETTER.D]: false,
  [PKG_BY_LETTER.E]: false,
  [PKG_BY_LETTER.F]: false,
});

const INITIAL_VERSIONS_100 = Object.freeze({
  [PKG_BY_LETTER.A]: '1.0.0',
  [PKG_BY_LETTER.B]: '1.0.0',
  [PKG_BY_LETTER.C]: '1.0.0',
  [PKG_BY_LETTER.D]: '1.0.0',
  [PKG_BY_LETTER.E]: '1.0.0',
  [PKG_BY_LETTER.F]: '1.0.0',
});
const UPDATED_VERSIONS_ACE_110 = Object.freeze({
  [PKG_BY_LETTER.A]: '1.1.0',
  [PKG_BY_LETTER.B]: '1.0.0',
  [PKG_BY_LETTER.C]: '1.1.0',
  [PKG_BY_LETTER.D]: '1.0.0',
  [PKG_BY_LETTER.E]: '1.1.0',
  [PKG_BY_LETTER.F]: '1.0.0',
});

const SCREENSHOT_FILES = Object.freeze([
  'C-S01-u09-applied.png',
  'C-S02-u09-popup.png',
  'C-S03-u10-popup-inuse.png',
  'C-S04-u10-fix-steps.png',
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function utcDayString(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function buildSeededInUseState() {
  const now = new Date();
  const at = now.toISOString();
  const day = utcDayString(now);
  const failedItems = IN_USE_SEED_NAMES.map((name) => ({
    name,
    from: '1.0.0',
    to: '1.1.0',
    state: 'failed',
    code: 'bundle-in-use',
    message: 'bundle-in-use: plugin is currently in use (seeded CI fixture)',
    reason: 'bundle-in-use: plugin is currently in use (seeded CI fixture)',
    inUse: true,
  }));
  const resultSummary = {
    at,
    day,
    reason: 'manual',
    source: 'pluginManager',
    checked: 3,
    updatable: 4,
    applied: [],
    failed: failedItems,
    deferred: [],
    skipped: [],
    pendingRefresh: [],
    note: 'seeded in-use failure state for UI-4C U10-Web validation',
  };
  return {
    version: 1,
    lastDay: null,
    lastCheckAt: at,
    lastResult: resultSummary,
    skipUntil: null,
    attempts: { day, count: 0 },
    agentsBusyStreak: 0,
    pendingRefresh: [],
    history: [],
    popupAckDay: null,
    popupPending: {
      day,
      at,
      result: {
        at,
        day,
        checked: 3,
        updatable: 4,
        applied: [],
        failed: failedItems.map((item) => ({
          name: item.name,
          reason: item.reason,
          code: item.code,
          inUse: true,
        })),
        deferred: [],
        note: resultSummary.note,
      },
    },
  };
}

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

function getUpdatePopupLocator(page) {
  return page
    .locator('[role="dialog"][aria-modal="true"]')
    .filter({ hasText: '插件自动更新' })
    .filter({ has: page.getByRole('button', { name: '稍后', exact: true }) });
}

// Strictly excludes UpdatePopup so onboarding dismissal never clicks the plugin's own dialog.
async function findVisibleOnboardingDialog(page) {
  const dialogs = page.locator(ONBOARDING_CANDIDATE_DIALOGS);
  const count = await dialogs.count().catch(() => 0);
  for (let i = count - 1; i >= 0; i -= 1) {
    const candidate = dialogs.nth(i);
    if (!(await candidate.isVisible().catch(() => false))) continue;
    const hasLaterBtn = await candidate
      .getByRole('button', { name: '稍后', exact: true })
      .count()
      .catch(() => 0);
    if (hasLaterBtn > 0) continue;
    return candidate;
  }
  return null;
}

async function findVisibleOnboardingAction(page) {
  const dialog = await findVisibleOnboardingDialog(page);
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
    const onboardingVisible = Array.from(document.querySelectorAll('[role="dialog"]')).some((el) => {
      if (el.getAttribute('data-shortcut-modal') === 'settings' || !isVisible(el)) return false;
      const buttons = Array.from(el.querySelectorAll('button'));
      return !buttons.some((btn) => (btn.textContent || '').trim() === '稍后');
    });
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
    const visibleMenus = Array.from(document.querySelectorAll('[role="menu"]')).filter(isVisible);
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

async function captureSafeFailureScreenshot(page, label, workDir, redact) {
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
      target = await firstVisible(getUpdatePopupLocator(page));
    }
    if (!target) {
      target = await findVisibleOnboardingDialog(page);
    }
    if (!target) {
      return { status: 'skipped', reason: 'no-safe-dialog-region' };
    }
    const failuresDir = path.join(workDir, 'failures');
    await mkdir(failuresDir, { recursive: true });
    const safeLabel = String(label || 'failure').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 64);
    const fileName = `${safeLabel}.png`;
    const png = await target.screenshot({ type: 'png', timeout: 5000, animations: 'disabled' });
    await writeFile(path.join(failuresDir, fileName), png);
    return { status: 'saved', file: fileName };
  } catch (err) {
    return { status: 'skipped', reason: 'capture-failed', detail: sanitizeDiagnosticText(err, redact, 160) };
  }
}

async function captureEvidenceScreenshot(page, targetLocator, fileName) {
  const screenshotsDir = process.env.UI4C_SCREENSHOTS;
  const workDir = process.env.UI4C_WORK_DIR;
  assertHostedCiRunner(workDir);
  if (!screenshotsDir || !path.isAbsolute(screenshotsDir)) {
    throw new Error('Refusing evidence screenshot: UI4C_SCREENSHOTS must be an absolute path.');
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
  diagnostic.screenshot = await captureSafeFailureScreenshot(page, `navigation-failure-${phase}`, process.env.UI4C_WORK_DIR, redact);
  diagnostic.error = sanitizeDiagnosticText(error, redact, 800);
  return diagnostic;
}

async function dismissOnboarding(page, {
  pageErrors = [],
  consoleErrors = [],
  clientScripts = [],
  redact = redactSecrets,
  deadline = Date.now() + 40_000,
} = {}) {
  const remaining = () => Math.max(0, deadline - Date.now());
  const bounded = (ms) => Math.min(ms, remaining());
  const popup = getUpdatePopupLocator(page);
  const fallbackTrigger = page
    .getByRole('button', { name: RE_SETTINGS })
    .and(page.locator('button[aria-haspopup="dialog"]'));
  const accountMenuTrigger = page
    .getByRole('button', { name: RE_ACCOUNT_MENU })
    .and(page.locator('button[aria-haspopup="menu"]'));

  try {
    const ready = await waitForCondition(async () => {
      if (await findVisibleOnboardingDialog(page)) return 'onboarding-dialog';
      if (await firstVisible(popup)) return 'update-popup';
      if (await firstVisible(fallbackTrigger)) return 'fallback-settings-trigger';
      if (await firstVisible(accountMenuTrigger)) return 'account-menu-trigger';
      return null;
    }, bounded(15_000), 200);
    if (!ready) {
      throw new Error('Host UI not ready: no onboarding dialog, update popup, or settings trigger became visible.');
    }

    let onboardingActions = 0;
    let quietSince = null;
    let onboardingComplete = false;
    const onboardingDeadline = Math.min(deadline, Date.now() + 20_000);
    const onboardingRemaining = () => Math.max(0, onboardingDeadline - Date.now());
    while (onboardingRemaining() > 0) {
      const dialog = await findVisibleOnboardingDialog(page);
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
      throw new Error('Onboarding budget exhausted before completing (20_000ms independent limit).');
    }
  } catch (error) {
    let diagnostic;
    try {
      diagnostic = await collectNavigationDiagnostics({
        page, phase: NAV_PHASE.HOST_NOT_READY, step: 'onboarding', error, pageErrors, consoleErrors, clientScripts, redact,
      });
    } catch (collectError) {
      diagnostic = {
        phase: NAV_PHASE.HOST_NOT_READY,
        step: 'onboarding',
        error: sanitizeDiagnosticText(error, redact, 800),
        diagnosticsError: sanitizeDiagnosticText(collectError, redact, 200),
        screenshot: { status: 'skipped', reason: 'diagnostic-collection-failed' },
      };
    }
    throw new Error(`[phase=${NAV_PHASE.HOST_NOT_READY}] UI-4C onboarding failed: ${JSON.stringify(diagnostic)}`);
  }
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
  const fallbackTrigger = page
    .getByRole('button', { name: RE_SETTINGS })
    .and(page.locator('button[aria-haspopup="dialog"]'));
  const accountMenuTrigger = page
    .getByRole('button', { name: RE_ACCOUNT_MENU })
    .and(page.locator('button[aria-haspopup="menu"]'));
  let phase = NAV_PHASE.HOST_NOT_READY;
  let step = 'onboarding';

  await dismissOnboarding(page, { pageErrors, consoleErrors, clientScripts, redact, deadline });

  try {
    if (remaining() <= 0) throw new Error('Navigation budget exhausted before opening settings.');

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

    phase = NAV_PHASE.PLUGIN_ENTRY_MISSING;
    step = 'plugin-nav-item';
    const pluginEntry = await waitForVisibleIn(settingsDialog, 'button', RE_PLUGIN_ENTRY, bounded(15_000));
    if (!pluginEntry) {
      throw new Error('Plugin auto update navigation entry is missing inside the visible settings dialog.');
    }
    phase = NAV_PHASE.PANEL_NOT_MOUNTED;
    await pluginEntry.click({ timeout: clickTimeout() });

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
    throw new Error(`[phase=${phase}] UI-4C settings navigation failed (${step}): ${JSON.stringify(diagnostic)}`);
  }
}

test.describe.serial('UI-4C real DSH Web native update and in-use repair validation', () => {
  let rootWorkDir = null;
  let u09Dir = null;
  let u10Dir = null;
  let sharedToolsDir = null;
  let registry = null;
  let host = null;
  let hostController = null;
  let context = null;
  let page = null;
  let apiSeq = 0;
  let inAuthBootstrap = false;
  let onRunResponseBoundary = null;
  let runBoundaryCrossed = false;
  const pageErrors = [];
  const consoleErrors = [];
  const apiRecords = [];
  const apiByRequest = new Map();
  const clientScripts = [];
  const state = { c01: false, c04: false };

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
  const countFailed = (pathname, method) =>
    apiRecords.filter((item) => !item.preAuth && matchApi(item, pathname, method) && isFailureRecord(item)).length;
  const failedApiDetails = () =>
    JSON.stringify(
      apiRecords
        .filter((item) => !item.preAuth && isFailureRecord(item))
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

  const settingsDialog = () => page.locator(SETTINGS_DIALOG);
  const updatePopup = () => getUpdatePopupLocator(page);
  const runBtn = () => settingsDialog().getByRole('button', { name: '立即检查', exact: true });
  const fixBtn = () => updatePopup().getByRole('button', { name: '关闭插件并更新，然后重启 DSH', exact: true });
  const laterBtn = () => updatePopup().getByRole('button', { name: '稍后', exact: true });

  const stopHostCleanly = async () => {
    if (page && !page.isClosed()) {
      await page.goto('about:blank', { waitUntil: 'load', timeout: 10_000 }).catch(() => {});
    }
    await waitForNoInFlight(5_000, 'API requests before host stop').catch(() => {});
    await (host?.stop?.() ?? hostController?.stop?.());
    host = null;
    hostController = null;
  };

  const assertInstallPhaseRegistryTimeline = (phaseName, label) => {
    const timeline = registry.getRedactedTimeline(phaseName);
    const violations = registry.getViolations(phaseName);
    const diag = () => JSON.stringify({
      queried: registry.getQueriedPackages(phaseName),
      violations,
      timeline,
    });

    assert.deepEqual(violations, [], `${label} registry violations: ${diag()}`);

    const tarballIndices = [];
    for (let i = 0; i < timeline.length; i += 1) {
      if (timeline[i].kind === 'tarball-download') tarballIndices.push(i);
    }
    assert.ok(tarballIndices.length >= ELIGIBLE_ACE.length, `${label} missing expected 1.1.0 downloads: ${diag()}`);
    const firstTarballIdx = tarballIndices[0];
    const lastTarballIdx = tarballIndices[tarballIndices.length - 1];

    // 1. Before any excluded package appears, listVersions must have queried exact [A, C, E].
    const firstExcludedIdx = timeline.findIndex((item) => EXCLUDED_BDF.includes(item.packageName));
    const preExcluded = firstExcludedIdx === -1 ? timeline : timeline.slice(0, firstExcludedIdx);
    const preExcludedPackages = [
      ...new Set(preExcluded.filter((item) => item.kind === 'packument').map((item) => item.packageName)),
    ].sort();
    assert.deepEqual(
      preExcludedPackages,
      [...ELIGIBLE_ACE].sort(),
      `${label} pre-excluded listVersions prefix must cover exact [A, C, E]: ${diag()}`,
    );

    // 2. All eligible A/C/E packuments must have been queried before the first 1.1.0 tarball download begins.
    const preTarballEligible = [
      ...new Set(
        timeline
          .slice(0, firstTarballIdx)
          .filter((item) => item.kind === 'packument' && ELIGIBLE_ACE.includes(item.packageName))
          .map((item) => item.packageName),
      ),
    ].sort();
    assert.deepEqual(
      preTarballEligible,
      [...ELIGIBLE_ACE].sort(),
      `${label} expected all eligible A/C/E packuments before first tarball download: ${diag()}`,
    );

    // 3. Excluded B/D/F requests are allowed ONLY as GET packuments from pnpm inside the updateBundle window
    //    (strictly before the final 1.1.0 tarball download), never as downloads or post-install queries.
    for (let i = 0; i < timeline.length; i += 1) {
      const item = timeline[i];
      if (!EXCLUDED_BDF.includes(item.packageName)) continue;
      assert.equal(item.kind, 'packument', `${label} excluded package must never trigger non-packument request: ${diag()}`);
      assert.equal(item.method, 'GET', `${label} excluded package packument must be GET: ${diag()}`);
      assert.ok(i < lastTarballIdx, `${label} excluded package packument occurred after final tarball download: ${diag()}`);
    }

    // 4. Exact 1.1.0 tarball downloads for A/C/E only (zero 1.0.0, zero B/D/F).
    assertExact110Downloads(phaseName);
  };

  const assertExact110Downloads = (phaseName) => {
    const downloads = registry.getTarballDownloads(phaseName);
    for (const d of downloads) {
      assert.equal(d.version, '1.1.0', `Unexpected download version in ${phaseName}: ${d.packageName}@${d.version}`);
      assert.ok(ELIGIBLE_ACE.includes(d.packageName), `Unexpected download package in ${phaseName}: ${d.packageName}`);
      assert.ok(!EXCLUDED_BDF.includes(d.packageName), `Excluded package downloaded in ${phaseName}: ${d.packageName}`);
    }
    const uniqueSorted = [...new Set(downloads.map((d) => `${d.packageName}@${d.version}`))].sort();
    assert.deepEqual(
      uniqueSorted,
      ELIGIBLE_ACE.map((name) => `${name}@1.1.0`).sort(),
      `Expected exact unique 1.1.0 downloads for A/C/E in ${phaseName}`,
    );
  };

  const startAndLogin = async (instanceWorkDir) => {
    const preAuthBefore = apiRecords.filter((item) => item.preAuth && isFailureRecord(item)).length;
    host = await startDshWeb({
      workDir: instanceWorkDir,
      registryUrl: registry.url,
      toolsDir: sharedToolsDir,
      timeoutMs: 90_000,
      onSpawn: (controller) => {
        hostController = controller;
      },
    });
    inAuthBootstrap = true;
    try {
      await host.authenticatePage(page);
    } finally {
      inAuthBootstrap = false;
    }
    assertStrictPreAuthFailures();
    // Remount UpdatePopup with the established session cookie if a pre-auth /status probe got 401/403.
    const preAuthAfter = apiRecords.filter((item) => item.preAuth && isFailureRecord(item)).length;
    if (preAuthAfter > preAuthBefore) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
    }
  };

  const fetchStatusInPage = async () => {
    const body = await page.evaluate(async () => {
      const res = await fetch('/dsh-auto-update/status', {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      return res.json();
    });
    await waitForNoInFlight(10_000, 'status fetch did not settle');
    return body;
  };

  const fetchPreviewInPage = async () => {
    const body = await page.evaluate(async () => {
      const res = await fetch('/dsh-auto-update/scope/preview', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(10_000),
      });
      return res.json();
    });
    await waitForNoInFlight(10_000, 'preview fetch did not settle');
    return body;
  };

  const assertDiskAndPreviewState = async ({ expectedVersions, label }) => {
    const profile = await host.readDiskProfileState();
    assert.ok(
      typeof profile.productSpec === 'string' && profile.productSpec.startsWith('file:'),
      `${label}: product package must remain local file: spec`,
    );
    assert.ok(
      profile.bundles.includes(PRODUCT_PKG_NAME),
      `${label}: product package must remain enabled in profile bundles`,
    );
    for (const pkg of FIXTURE_PACKAGES) {
      assert.equal(
        profile.installedVersions[pkg.name],
        expectedVersions[pkg.name],
        `${label}: disk version mismatch for ${pkg.name}`,
      );
      assert.equal(
        profile.bundles.includes(pkg.name),
        EXPECTED_ENABLED_MAP[pkg.name],
        `${label}: disk enabled state mismatch for ${pkg.name}`,
      );
    }

    const preview = await fetchPreviewInPage();
    assert.equal(preview.ok, true, `${label}: preview must succeed`);
    assert.equal(preview.total, 6, `${label}: preview total must be 6`);
    assert.equal(preview.included, 3, `${label}: preview included must be 3`);
    assert.equal(preview.excluded, 3, `${label}: preview excluded must be 3`);
    assert.deepEqual(preview.uninstalled, [], `${label}: unexpected uninstalled items`);
    const byName = new Map(preview.plugins.map((item) => [item.name, item]));
    for (const pkg of FIXTURE_PACKAGES) {
      const row = byName.get(pkg.name);
      assert.ok(row, `${label}: missing preview row for ${pkg.name}`);
      assert.equal(row.version, expectedVersions[pkg.name], `${label}: preview version mismatch for ${pkg.name}`);
      assert.equal(row.enabled, EXPECTED_ENABLED_MAP[pkg.name], `${label}: preview enabled state mismatch for ${pkg.name}`);
      assert.equal(row.included, ELIGIBLE_ACE.includes(pkg.name), `${label}: preview included mismatch for ${pkg.name}`);
    }
    return { profile, preview };
  };

  const cleanup = async () => {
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
    rootWorkDir = process.env.UI4C_WORK_DIR;
    assertHostedCiRunner(rootWorkDir);
    if (!process.env.UI4C_CHROMIUM_PATH) {
      throw new Error('Refusing UI-4C run: UI4C_CHROMIUM_PATH must point to the prepared Chromium executable.');
    }
    if (!process.env.UI4C_SCREENSHOTS || !path.isAbsolute(process.env.UI4C_SCREENSHOTS)) {
      throw new Error('Refusing UI-4C run: UI4C_SCREENSHOTS must be an absolute path.');
    }

    const summary = JSON.parse(await readFile(path.join(rootWorkDir, 'prep-summary.json'), 'utf8'));
    assert.equal(summary.stage, 'UI-4C');
    assert.equal(summary.dshVersion, PINNED_DSH_VERSION);
    assert.equal(summary.productPackage.name, PRODUCT_PKG_NAME);
    sharedToolsDir = summary.toolsDir;
    u09Dir = summary.u09Dir;
    u10Dir = summary.u10Dir;
    assertHostedCiRunner(sharedToolsDir);
    assertHostedCiRunner(u09Dir);
    assertHostedCiRunner(u10Dir);

    registry = await createFixtureRegistry({
      workDir: rootWorkDir,
      phase: 'quiet',
      allowTarball100: false,
      allowTarball110: false,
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
    });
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
  });

  test.afterEach(async ({}, testInfo) => {
    onRunResponseBoundary = null;
    if (testInfo.status !== testInfo.expectedStatus && page && !page.isClosed()) {
      const id = testInfo.title.split(/\s+/)[0] || 'test';
      await captureSafeFailureScreenshot(page, `failure-${id}`, rootWorkDir, redactSafe);
    }
  });

  test.afterAll(async () => {
    test.setTimeout(30_000);
    await cleanup();
  });

  test('C01 verifies U09 native update applies eligible A/C/E to 1.1.0 while preserving enabled/disabled states and excluding B/D/F', async () => {
    test.setTimeout(240_000);
    registry.setPhase('c01-quiet', { allowTarball100: false, allowTarball110: false });

    await startAndLogin(u09Dir);

    const unauthStatus = await fetch(`${host.origin}/dsh-auto-update/status`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    assert.ok(
      unauthStatus.status === 401 || unauthStatus.status === 403,
      `Expected unauthenticated /status to reject with 401/403, got ${unauthStatus.status}`,
    );

    const initialLogs = await host.readHostLogEntries();
    assert.ok(
      initialLogs.some((entry) => entry.event === 'pm-service' && String(entry.message || '').includes('pluginManager 注入成功')),
      'Expected pluginManager injection success in u09 host log.',
    );
    assert.ok(initialLogs.some((entry) => entry.event === 'armed'), 'Expected armed log in u09.');
    assert.equal(
      initialLogs.filter((entry) => entry.event === 'checked' || entry.event === 'updated' || entry.event === 'fix-start').length,
      0,
      'Unexpected background run/update/fix before C01 manual check.',
    );

    await openPluginSettingsPage(page, { pageErrors, consoleErrors, clientScripts, redact: redactSafe });
    const dlg = settingsDialog();
    await expect(dlg.getByRole('switch', { name: '发现更新就自动安装' })).toBeChecked();
    await expect(dlg.getByText(/3 个参与检查 · 3 个跳过/)).toBeVisible();
    await assertDiskAndPreviewState({ expectedVersions: INITIAL_VERSIONS_100, label: 'C01-before' });

    // Switch registry to allow 1.1.0 ONLY for eligible A/C/E.
    registry.setPhase('c01-u09-update', {
      allowTarball100: false,
      allowTarball110: true,
      allowedTarball110Packages: ELIGIBLE_ACE,
    });
    runBoundaryCrossed = false;
    onRunResponseBoundary = () => {
      runBoundaryCrossed = true;
      registry.setPhase('c01-post-run', { allowTarball100: false, allowTarball110: false });
    };

    const runIssuedBefore = countIssued('/dsh-auto-update/run', 'POST');
    const runCompletedBefore = countCompleted('/dsh-auto-update/run', 'POST');
    const statusBefore = countCompleted('/dsh-auto-update/status', 'GET');
    const logBefore = countCompleted('/dsh-auto-update/log', 'GET');
    const previewBefore = countCompleted('/dsh-auto-update/scope/preview', 'POST');

    await runBtn().click();
    await expect.poll(() => countCompleted('/dsh-auto-update/run', 'POST'), { timeout: 180_000 }).toBe(runCompletedBefore + 1);
    assert.equal(runBoundaryCrossed, true, 'Expected POST /run response boundary to switch registry phase.');
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), runIssuedBefore + 1, 'Expected exactly 1 POST /run.');

    const runBody = latestCompleted('/dsh-auto-update/run', 'POST')?.json;
    assert.ok(runBody && runBody.ok === true, `Expected /run ok=true, got ${JSON.stringify(runBody)}`);
    assert.equal(runBody.result?.source, 'pluginManager');
    assert.equal(runBody.result?.checked, 3);
    assert.equal(runBody.result?.updatable, 3);
    assert.deepEqual(runBody.result?.scope, { mode: 'enabled', eligible: 3, excluded: 3 });
    assert.deepEqual(runBody.result?.failed, []);
    const appliedSorted = (runBody.result?.applied || [])
      .map((item) => ({ name: item.name, from: item.from, to: item.installed || item.to }))
      .sort((a, b) => a.name.localeCompare(b.name));
    assert.deepEqual(
      appliedSorted,
      ELIGIBLE_ACE.map((name) => ({ name, from: '1.0.0', to: '1.1.0' })),
    );

    await expect.poll(() => countCompleted('/dsh-auto-update/status', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(statusBefore + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/log', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(logBefore + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/scope/preview', 'POST'), { timeout: 15_000 }).toBeGreaterThanOrEqual(previewBefore + 1);
    await waitForNoInFlight(15_000, 'C01 post-run API requests did not settle');

    await expect(dlg.getByText('检查 3 个，更新 3 个，失败 0 个', { exact: true })).toBeVisible({ timeout: 15_000 });
    await captureEvidenceScreenshot(page, dlg, 'C-S01-u09-applied.png');

    assert.deepEqual(registry.getQueriedPackages('c01-quiet'), []);
    assertInstallPhaseRegistryTimeline('c01-u09-update', 'C01');
    assert.deepEqual(registry.getQueriedPackages('c01-post-run'), []);
    assert.deepEqual(registry.getTarballDownloads('c01-post-run'), []);
    assert.deepEqual(registry.getViolations(), []);

    await assertDiskAndPreviewState({ expectedVersions: UPDATED_VERSIONS_ACE_110, label: 'C01-after' });
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.deepEqual(pageErrors, []);
    state.c01 = true;
  });

  test('C02 verifies U09 persistence across host restart, UpdatePopup ack, and idempotent re-check with zero downloads', async () => {
    test.setTimeout(180_000);
    assert.ok(state.c01, 'C01 must pass before C02.');

    const oldPid = host.pid;
    await stopHostCleanly();
    registry.setPhase('c02-after-restart', { allowTarball100: false, allowTarball110: false });
    await startAndLogin(u09Dir);
    assert.ok(host.pid && host.pid !== oldPid, `Expected new u09 PID after restart (old=${oldPid}, new=${host.pid})`);

    await dismissOnboarding(page, { pageErrors, consoleErrors, clientScripts, redact: redactSafe });
    const popup = updatePopup();
    await expect(popup).toBeVisible({ timeout: 30_000 });
    await expect(popup.getByText('已更新 3 个', { exact: true })).toBeVisible();
    for (const name of ELIGIBLE_ACE) {
      const row = popup.locator('li').filter({ hasText: name });
      await expect(row).toHaveCount(1);
      await expect(row.getByText(name, { exact: true })).toBeVisible();
      await expect(row.getByText('1.0.0 → 1.1.0', { exact: true })).toBeVisible();
    }
    await captureEvidenceScreenshot(page, popup, 'C-S02-u09-popup.png');

    const ackBefore = countCompleted('/dsh-auto-update/popup/ack', 'POST');
    await laterBtn().click();
    await expect.poll(() => countCompleted('/dsh-auto-update/popup/ack', 'POST'), { timeout: 15_000 }).toBe(ackBefore + 1);
    await expect(popup).toHaveCount(0);

    await openPluginSettingsPage(page, { pageErrors, consoleErrors, clientScripts, redact: redactSafe });
    await assertDiskAndPreviewState({ expectedVersions: UPDATED_VERSIONS_ACE_110, label: 'C02-after-restart' });

    // Idempotent re-check with 1.1.0 downloads disabled.
    registry.setPhase('c02-recheck', { allowTarball100: false, allowTarball110: false });
    runBoundaryCrossed = false;
    onRunResponseBoundary = () => {
      runBoundaryCrossed = true;
      registry.setPhase('c02-post-recheck', { allowTarball100: false, allowTarball110: false });
    };
    const runCompletedBefore = countCompleted('/dsh-auto-update/run', 'POST');
    const statusBefore = countCompleted('/dsh-auto-update/status', 'GET');
    const previewBefore = countCompleted('/dsh-auto-update/scope/preview', 'POST');

    await runBtn().click();
    await expect.poll(() => countCompleted('/dsh-auto-update/run', 'POST'), { timeout: 60_000 }).toBe(runCompletedBefore + 1);
    assert.equal(runBoundaryCrossed, true);
    const runBody = latestCompleted('/dsh-auto-update/run', 'POST')?.json;
    assert.equal(runBody?.ok, true);
    assert.equal(runBody?.result?.checked, 3);
    assert.equal(runBody?.result?.updatable, 0);
    assert.deepEqual(runBody?.result?.applied, []);
    assert.deepEqual(runBody?.result?.failed, []);
    assert.match(String(runBody?.result?.note || ''), /已是最新/);

    await expect.poll(() => countCompleted('/dsh-auto-update/status', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(statusBefore + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/scope/preview', 'POST'), { timeout: 15_000 }).toBeGreaterThanOrEqual(previewBefore + 1);
    await waitForNoInFlight(15_000, 'C02 post-recheck API requests did not settle');

    await expect(settingsDialog().getByText('检查 3 个，更新 0 个，失败 0 个', { exact: true })).toBeVisible({ timeout: 15_000 });
    assert.deepEqual(registry.getQueriedPackages('c02-after-restart'), []);
    assert.deepEqual(registry.getQueriedPackages('c02-recheck'), [...ELIGIBLE_ACE].sort());
    assert.deepEqual(registry.getTarballDownloads('c02-recheck'), []);
    assert.deepEqual(registry.getQueriedPackages('c02-post-recheck'), []);
    assert.deepEqual(registry.getViolations(), []);

    await assertDiskAndPreviewState({ expectedVersions: UPDATED_VERSIONS_ACE_110, label: 'C02-after-recheck' });
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.deepEqual(pageErrors, []);

    await stopHostCleanly();
  });

  test('C03 verifies U10 check-only repair (autoApply=false) does not disable, install, or schedule restart', async () => {
    test.setTimeout(150_000);
    await stopHostCleanly();

    await writeIsolatedAutoUpdateConfig({ workDir: u10Dir, config: UI4C_U10_INITIAL_CONFIG });
    await writeIsolatedAutoUpdateState({ workDir: u10Dir, state: buildSeededInUseState() });

    registry.setPhase('c03-u10-check-only', { allowTarball100: false, allowTarball110: false });
    await startAndLogin(u10Dir);
    await dismissOnboarding(page, { pageErrors, consoleErrors, clientScripts, redact: redactSafe });

    const popup = updatePopup();
    await expect(popup).toBeVisible({ timeout: 30_000 });
    await expect(fixBtn()).toBeVisible();

    const fixIssuedBefore = countIssued('/dsh-auto-update/fix', 'POST');
    const fixCompletedBefore = countCompleted('/dsh-auto-update/fix', 'POST');
    await fixBtn().click();
    await expect.poll(() => countCompleted('/dsh-auto-update/fix', 'POST'), { timeout: 15_000 }).toBe(fixCompletedBefore + 1);
    assert.equal(countIssued('/dsh-auto-update/fix', 'POST'), fixIssuedBefore + 1);

    let finalStatus = null;
    await expect.poll(async () => {
      const s = await fetchStatusInPage();
      if (s?.fix?.done === true && s?.fix?.running === false) {
        finalStatus = s;
        return true;
      }
      return false;
    }, { timeout: 90_000, intervals: [1500] }).toBe(true);

    registry.setPhase('c03-post-fix', { allowTarball100: false, allowTarball110: false });
    await expect(popup.getByText('重新更新：装上 0 个，失败 0 个', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(popup.getByText('未重启：没有需要重启的变化', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(popup.getByText('处理中…', { exact: true })).toHaveCount(0);
    await waitForNoInFlight(15_000, 'C03 post-fix API requests did not settle');

    const steps = finalStatus.fix.steps || [];
    assert.deepEqual(steps.filter((s) => s.step === 'disable'), [], 'autoApply=false must not disable any plugin');
    assert.deepEqual(steps.filter((s) => s.step === 'restore'), [], 'autoApply=false must not restore any plugin');
    const updateStep = steps.find((s) => s.step === 'update');
    assert.ok(updateStep && updateStep.ok === true, `Expected update step ok=true, got ${JSON.stringify(updateStep)}`);
    assert.deepEqual(updateStep.applied, []);
    assert.deepEqual(updateStep.failed, []);
    const restartStep = steps.find((s) => s.step === 'restart');
    assert.equal(restartStep?.ok, false);
    assert.equal(restartStep?.reason, '没有需要重启的变化');

    assert.equal(finalStatus.last?.reason, 'fix');
    assert.equal(finalStatus.last?.checked, 3);
    assert.equal(finalStatus.last?.updatable, 3);
    assert.deepEqual(finalStatus.last?.applied, []);
    assert.deepEqual(finalStatus.last?.failed, []);

    assert.deepEqual(registry.getQueriedPackages('c03-u10-check-only'), [...ELIGIBLE_ACE].sort());
    assert.deepEqual(registry.getTarballDownloads('c03-u10-check-only'), []);
    assert.deepEqual(registry.getQueriedPackages('c03-post-fix'), []);
    assert.deepEqual(registry.getViolations(), []);

    await assertDiskAndPreviewState({ expectedVersions: INITIAL_VERSIONS_100, label: 'C03-after' });
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.deepEqual(pageErrors, []);
  });

  test('C04 verifies U10 one-click repair disables only eligible enabled A, reruns snapshot for A/C/E, restores A, and keeps B/D/F untouched', async () => {
    test.setTimeout(240_000);
    await stopHostCleanly();

    await writeIsolatedAutoUpdateConfig({
      workDir: u10Dir,
      config: { ...UI4C_U10_INITIAL_CONFIG, autoApply: true },
    });
    await writeIsolatedAutoUpdateState({ workDir: u10Dir, state: buildSeededInUseState() });

    registry.setPhase('c04-before-fix', { allowTarball100: false, allowTarball110: false });
    await startAndLogin(u10Dir);
    await dismissOnboarding(page, { pageErrors, consoleErrors, clientScripts, redact: redactSafe });

    const popup = updatePopup();
    await expect(popup).toBeVisible({ timeout: 30_000 });
    await expect(popup.getByText('更新失败 4 个', { exact: true })).toBeVisible();
    for (const name of IN_USE_SEED_NAMES) {
      await expect(popup.getByText(name, { exact: true })).toBeVisible();
    }
    await expect(fixBtn()).toBeVisible();
    await captureEvidenceScreenshot(page, popup, 'C-S03-u10-popup-inuse.png');
    assert.deepEqual(registry.getQueriedPackages('c04-before-fix'), []);
    assert.deepEqual(registry.getTarballDownloads('c04-before-fix'), []);

    // Switch registry to allow 1.1.0 ONLY for eligible A/C/E during real repair.
    registry.setPhase('c04-u10-fix', {
      allowTarball100: false,
      allowTarball110: true,
      allowedTarball110Packages: ELIGIBLE_ACE,
    });

    const fixIssuedBefore = countIssued('/dsh-auto-update/fix', 'POST');
    const fixCompletedBefore = countCompleted('/dsh-auto-update/fix', 'POST');
    await fixBtn().click();
    await expect.poll(() => countCompleted('/dsh-auto-update/fix', 'POST'), { timeout: 15_000 }).toBe(fixCompletedBefore + 1);
    assert.equal(countIssued('/dsh-auto-update/fix', 'POST'), fixIssuedBefore + 1);

    let finalStatus = null;
    await expect.poll(async () => {
      const s = await fetchStatusInPage();
      if (s?.fix?.done === true && s?.fix?.running === false) {
        finalStatus = s;
        return true;
      }
      return false;
    }, { timeout: 200_000, intervals: [1500] }).toBe(true);

    registry.setPhase('c04-post-fix', { allowTarball100: false, allowTarball110: false });
    await expect(popup.getByText(`${PKG_BY_LETTER.A}：已关闭`, { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(popup.getByText('重新更新：装上 3 个，失败 0 个', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(popup.getByText(`${PKG_BY_LETTER.A}：restore`, { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(popup.getByText('未重启：not-desktop', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(popup.getByText('处理中…', { exact: true })).toHaveCount(0);
    await waitForNoInFlight(15_000, 'C04 post-fix API requests did not settle');

    await captureEvidenceScreenshot(page, popup, 'C-S04-u10-fix-steps.png');

    const steps = finalStatus.fix.steps || [];
    const disableSteps = steps.filter((s) => s.step === 'disable');
    const restoreSteps = steps.filter((s) => s.step === 'restore');
    const updateStep = steps.find((s) => s.step === 'update');
    const restartStep = steps.find((s) => s.step === 'restart');

    assert.equal(disableSteps.length, 1, `Expected only plugin A disabled, got ${JSON.stringify(disableSteps)}`);
    assert.equal(disableSteps[0].name, PKG_BY_LETTER.A);
    assert.equal(disableSteps[0].ok, true);
    assert.ok(OK_APPLICATIONS.has(disableSteps[0].application), `Unexpected disable application: ${disableSteps[0].application}`);

    assert.ok(updateStep && updateStep.ok === true, `Expected update step ok=true, got ${JSON.stringify(updateStep)}`);
    assert.equal((updateStep.applied || []).length, 3);
    assert.deepEqual(updateStep.failed, []);

    assert.equal(restoreSteps.length, 1, `Expected only plugin A restored, got ${JSON.stringify(restoreSteps)}`);
    assert.equal(restoreSteps[0].name, PKG_BY_LETTER.A);
    assert.equal(restoreSteps[0].ok, true);
    assert.ok(OK_APPLICATIONS.has(restoreSteps[0].application), `Unexpected restore application: ${restoreSteps[0].application}`);

    assert.equal(restartStep?.ok, false);
    assert.equal(restartStep?.reason, 'not-desktop');

    assert.equal(finalStatus.last?.reason, 'fix');
    assert.equal(finalStatus.last?.source, 'pluginManager');
    assert.equal(finalStatus.last?.checked, 3);
    assert.equal(finalStatus.last?.updatable, 3);
    assert.deepEqual(finalStatus.last?.scope, { mode: 'enabled', eligible: 3, excluded: 3 });
    assert.deepEqual(finalStatus.last?.failed, []);
    const appliedSorted = (finalStatus.last?.applied || [])
      .map((item) => ({ name: item.name, from: item.from, to: item.installed || item.to }))
      .sort((a, b) => a.name.localeCompare(b.name));
    assert.deepEqual(
      appliedSorted,
      ELIGIBLE_ACE.map((name) => ({ name, from: '1.0.0', to: '1.1.0' })),
    );

    assertInstallPhaseRegistryTimeline('c04-u10-fix', 'C04');
    assert.deepEqual(registry.getQueriedPackages('c04-post-fix'), []);
    assert.deepEqual(registry.getTarballDownloads('c04-post-fix'), []);
    assert.deepEqual(registry.getViolations(), []);

    await assertDiskAndPreviewState({ expectedVersions: UPDATED_VERSIONS_ACE_110, label: 'C04-after' });
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.deepEqual(pageErrors, []);
    state.c04 = true;
  });

  test('C05 verifies U10 post-fix persistence across restart, clean host logs, desktop boundary, and all 4 screenshots', async () => {
    test.setTimeout(150_000);
    assert.ok(state.c04, 'C04 must pass before C05.');

    const oldPid = host.pid;
    await stopHostCleanly();
    registry.setPhase('c05-after-restart', { allowTarball100: false, allowTarball110: false });
    await startAndLogin(u10Dir);
    assert.ok(host.pid && host.pid !== oldPid, `Expected new u10 PID after restart (old=${oldPid}, new=${host.pid})`);

    await dismissOnboarding(page, { pageErrors, consoleErrors, clientScripts, redact: redactSafe });
    const popup = updatePopup();
    await expect(popup).toBeVisible({ timeout: 30_000 });
    await expect(popup.getByText('已更新 3 个', { exact: true })).toBeVisible();
    const ackBefore = countCompleted('/dsh-auto-update/popup/ack', 'POST');
    await laterBtn().click();
    await expect.poll(() => countCompleted('/dsh-auto-update/popup/ack', 'POST'), { timeout: 15_000 }).toBe(ackBefore + 1);
    await expect(popup).toHaveCount(0);

    await openPluginSettingsPage(page, { pageErrors, consoleErrors, clientScripts, redact: redactSafe });
    await assertDiskAndPreviewState({ expectedVersions: UPDATED_VERSIONS_ACE_110, label: 'C05-after-restart' });

    const status = await fetchStatusInPage();
    assert.equal(status.desktop?.isDesktop, false, 'Expected Ubuntu Web runner desktop.isDesktop === false');
    assert.equal(status.running, false);
    assert.equal(status.fix?.running, false);

    const logs = await host.readHostLogEntries();
    assert.equal(
      logs.filter((entry) => entry.event === 'fix-start').length,
      2,
      'Expected exactly 2 fix-start log entries (C03 empty, C04 plugin A only).',
    );
    const c04FixStart = logs.find(
      (entry) => entry.event === 'fix-start' && String(entry.message || '').includes(PKG_BY_LETTER.A),
    );
    assert.ok(c04FixStart, 'Expected fix-start log entry listing plugin A.');
    for (const other of [PKG_BY_LETTER.B, PKG_BY_LETTER.C, PKG_BY_LETTER.D, PKG_BY_LETTER.E, PKG_BY_LETTER.F]) {
      assert.ok(!String(c04FixStart.message || '').includes(other), `fix-start must not list ${other}`);
    }
    for (const name of ELIGIBLE_ACE) {
      assert.ok(
        logs.some((entry) => entry.event === 'updated' && String(entry.message || '').includes(`${name}: 1.0.0 → 1.1.0`)),
        `Expected updated log entry for ${name}`,
      );
    }
    assert.ok(
      logs.some((entry) => entry.event === 'fix-done' && String(entry.message || '').includes('装上 3 个，失败 0 个，重启 未安排')),
      'Expected fix-done log summary for C04.',
    );
    const forbiddenEvents = new Set([
      'fix-disable-failed',
      'fix-restore-failed',
      'fix-failed',
      'update-failed',
      'update-exception',
      'config-invalid',
    ]);
    assert.deepEqual(
      logs.filter((entry) => forbiddenEvents.has(entry.event)),
      [],
      'Unexpected failure entries in u10 host log.',
    );

    assert.deepEqual(registry.getQueriedPackages('c05-after-restart'), []);
    assert.deepEqual(registry.getTarballDownloads('c05-after-restart'), []);
    assert.deepEqual(registry.getViolations(), []);
    assert.equal(countFailed(), 0, `Unexpected API failures: ${failedApiDetails()}`);
    assert.deepEqual(pageErrors, []);

    const screenshotsDir = process.env.UI4C_SCREENSHOTS;
    for (const fileName of SCREENSHOT_FILES) {
      const info = await stat(path.join(screenshotsDir, fileName));
      assert.ok(info.isFile() && info.size > 0, `Expected non-empty screenshot: ${fileName}`);
    }
  });
});
