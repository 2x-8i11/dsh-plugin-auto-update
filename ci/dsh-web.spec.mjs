import { test, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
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
  startDshWeb,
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

test.describe.serial('UI-4B-1 real DSH Web feasibility', () => {
  let registry = null;
  let host = null;
  let hostController = null;
  let context = null;
  let page = null;
  let apiSeq = 0;
  let authBoundarySeq = 0;
  let onRunResponseBoundary = null;
  let runBoundaryCrossed = false;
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
  const countFailed = (pathname, method) =>
    apiRecords.filter((item) => item.seq > authBoundarySeq && matchApi(item, pathname, method) && (item.state === 'failed' || (item.status !== null && item.status >= 400))).length;
  const failedApiDetails = () =>
    JSON.stringify(
      apiRecords
        .filter((item) => item.seq > authBoundarySeq && (item.state === 'failed' || (item.status !== null && item.status >= 400)))
        .map((item) => ({
          seq: item.seq,
          method: item.method,
          pathname: item.pathname,
          state: item.state,
          status: item.status,
          failure: item.failure ? redactSafe(item.failure) : null,
        })),
    );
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
    const workDir = process.env.UI4B_WORK_DIR;
    assertHostedCiRunner(workDir);
    if (!process.env.UI4B_CHROMIUM_PATH) {
      throw new Error('Refusing UI-4B-1 run: UI4B_CHROMIUM_PATH must point to the prepared Chromium executable.');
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
      });
      // Bounded, pathname-only tracking of same-origin script resources for navigation diagnostics.
      page.on('request', (request) => {
        try {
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

    const unauthStatus = await fetch(`${host.origin}/dsh-auto-update/status`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    assert.ok(
      unauthStatus.status === 401 || unauthStatus.status === 403,
      `Expected unauthenticated /status to reject with 401/403, got ${unauthStatus.status}`,
    );

    await host.authenticatePage(page);
    authBoundarySeq = apiSeq;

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

    await openPluginSettingsPage(page, {
      pageErrors,
      consoleErrors,
      clientScripts,
      redact: redactSafe,
    });
    assert.deepEqual(pageErrors, []);
    state.b01 = true;
  });

  test('B02 verifies authenticated plugin routes, Chinese UI, card order, disk config, and quiet state', async () => {
    assert.ok(state.b01, 'B01 must pass before B02.');

    // Verify unauthenticated rejection using side-effect-free endpoints only (never POST /run anonymously).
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
    const preAuthFailures = apiRecords.filter(
      (item) => item.seq <= authBoundarySeq && (item.state === 'failed' || (item.status !== null && item.status >= 400)),
    );
    const unexpectedPreAuthFailures = preAuthFailures.filter((item) => !(
      item.method === 'GET'
      && item.pathname === '/dsh-auto-update/status'
      && (item.status === 401 || item.status === 403 || item.state === 'failed')
    ));
    assert.deepEqual(
      unexpectedPreAuthFailures.map((item) => ({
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
    assert.equal(countFailed(), 0, `Unexpected API failures after authentication: ${failedApiDetails()}`);
    assert.equal(countInFlight(), 0, `Unexpected in-flight API requests: ${inFlightApiDetails()}`);
    assert.deepEqual(registry.getQueriedPackages('quiet'), []);
    assert.deepEqual(registry.getUnexpectedQueries(), []);
    assert.deepEqual(registry.getTarballDownloads(), []);
    assert.deepEqual(registry.getViolations(), []);
    assert.deepEqual(pageErrors, []);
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
    await page.getByRole('button', { name: '刷新更新范围预览' }).click();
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

    const settingsDialog = page.locator(SETTINGS_DIALOG);
    await expect(settingsDialog.getByText(/2 个参与检查 · 4 个跳过/)).toBeVisible();
    await settingsDialog.getByRole('button', { name: /查看插件详情/ }).click();
    await expect(settingsDialog.getByRole('button', { name: /收起插件详情/ })).toBeVisible();
    await expect(settingsDialog.getByText('参与检查（2）', { exact: true })).toBeVisible();
    await expect(settingsDialog.getByText('跳过检查（4）', { exact: true })).toBeVisible();
    for (const pkg of FIXTURE_PACKAGES) {
      const escapedName = pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const statusLabel = pkg.initialEnabled ? '已启用' : '已停用';
      const entryPattern = new RegExp(`^${escapedName}(?:\\s*v1\\.0\\.0\\s*·\\s*${statusLabel})?$`);
      await expect(settingsDialog.getByText(entryPattern).first()).toBeVisible();
    }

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

  test('B09 probe verifies allowlist C/E real check-only run queries only C and E without installing', async () => {
    test.setTimeout(90_000);
    assert.ok(state.b01 && state.b02 && state.b03, 'B01-B03 must pass before B09 probe.');

    const cfgBeforeSave = countIssued('/dsh-auto-update/config', 'POST');
    const cfgCompletedBeforeSave = countCompleted('/dsh-auto-update/config', 'POST');
    const statusBeforeSave = countCompleted('/dsh-auto-update/status', 'GET');
    const previewBeforeSave = countCompleted('/dsh-auto-update/scope/preview', 'POST');

    const saveBtn = page.getByRole('button', { name: '保存', exact: true });
    const runBtn = page.getByRole('button', { name: '立即检查', exact: true });
    await saveBtn.click();

    await expect.poll(() => countCompleted('/dsh-auto-update/config', 'POST'), { timeout: 15_000 }).toBe(cfgCompletedBeforeSave + 1);
    const saveRecord = latestCompleted('/dsh-auto-update/config', 'POST');
    assert.ok(saveRecord && saveRecord.status === 200 && saveRecord.json?.ok === true, 'Expected save HTTP 200 ok=true');

    // Wait until post-save status refresh, preview refresh, and button unlock all settle.
    await expect.poll(() => countCompleted('/dsh-auto-update/status', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(statusBeforeSave + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/scope/preview', 'POST'), { timeout: 15_000 }).toBeGreaterThanOrEqual(previewBeforeSave + 1);
    await waitForNoInFlight(15_000, 'B09 post-save API requests did not settle');
    await expect(page.getByText('已保存')).toBeVisible();
    await expect(page.getByText(/2 个参与检查 · 4 个跳过/)).toBeVisible();
    await expect(saveBtn).toBeEnabled();
    await expect(runBtn).toBeEnabled();

    const diskBefore = await host.readDiskConfig();
    assert.equal(diskBefore.enabled, false);
    assert.equal(diskBefore.autoApply, false);
    assert.deepEqual(diskBefore.updateScope, INITIAL_ALLOWLIST_CONFIG.updateScope);

    const statusBefore = await page.evaluate(async () => {
      const res = await fetch('/dsh-auto-update/status', {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      return res.json();
    });
    assert.equal(statusBefore.config.enabled, false);
    assert.equal(statusBefore.config.autoApply, false);
    assert.equal(statusBefore.running, false);
    assert.equal(statusBefore.last, null);
    assert.equal(statusBefore.fix.running, false);
    assert.deepEqual(statusBefore.config.updateScope, INITIAL_ALLOWLIST_CONFIG.updateScope);

    const logsBeforeRun = await host.readHostLogEntries();
    await waitForNoInFlight(10_000, 'B09 pre-run status verification request did not settle');
    assert.equal(logsBeforeRun.filter((entry) => entry.event === 'checked').length, 0);
    assert.equal(logsBeforeRun.filter((entry) => entry.event === 'fix-start').length, 0);
    assert.equal(logsBeforeRun.filter((entry) => entry.event === 'updated').length, 0);
    assert.equal(countIssued('/dsh-auto-update/config', 'POST'), cfgBeforeSave + 1);
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), 0);
    assert.equal(countIssued('/dsh-auto-update/fix', 'POST'), 0);
    assert.equal(countFailed(), 0, `Unexpected API failures after authentication: ${failedApiDetails()}`);
    assert.equal(countInFlight(), 0, `Unexpected in-flight API requests: ${inFlightApiDetails()}`);
    assert.deepEqual(registry.getQueriedPackages('preview'), []);
    assert.deepEqual(registry.getViolations(), []);

    registry.setPhase('check', { allowTarball100: false });
    runBoundaryCrossed = false;
    onRunResponseBoundary = () => {
      runBoundaryCrossed = true;
      registry.setPhase('post-check', { allowTarball100: false });
    };
    const statusBeforeRun = countCompleted('/dsh-auto-update/status', 'GET');
    const logBeforeRun = countCompleted('/dsh-auto-update/log', 'GET');
    const previewBeforeRun = countCompleted('/dsh-auto-update/scope/preview', 'POST');

    await runBtn.click();
    await expect.poll(() => countCompleted('/dsh-auto-update/run', 'POST'), { timeout: 60_000 }).toBe(1);
    assert.equal(runBoundaryCrossed, true, 'Expected synchronous /run response phase boundary transition.');
    const runRecord = latestCompleted('/dsh-auto-update/run', 'POST');
    assert.ok(runRecord && runRecord.status === 200 && runRecord.json, 'Expected single /run HTTP 200 response');
    const runBody = runRecord.json;

    // Wait for post-run UI summary, status/log/preview refreshes, and button unlock (all strictly in post-check phase).
    await expect(page.getByText('检查 2 个，发现 2 个可更新（只检查，不安装）')).toBeVisible();
    await expect.poll(() => countCompleted('/dsh-auto-update/status', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(statusBeforeRun + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/log', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(logBeforeRun + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/scope/preview', 'POST'), { timeout: 15_000 }).toBeGreaterThanOrEqual(previewBeforeRun + 1);
    await waitForNoInFlight(15_000, 'B09 post-run refresh API requests did not settle');
    await expect(runBtn).toBeEnabled();
    await expect(saveBtn).toBeEnabled();

    const postRunPreview = latestCompleted('/dsh-auto-update/scope/preview', 'POST');
    assert.ok(postRunPreview && postRunPreview.status === 200 && postRunPreview.json?.ok === true, 'Expected post-run preview HTTP 200 ok=true');
    assert.equal(postRunPreview.json.total, 6);
    assert.equal(postRunPreview.json.included, 2);
    assert.equal(postRunPreview.json.excluded, 4);

    assert.equal(runBody.ok, true);
    assert.equal(runBody.error, null);
    assert.equal(runBody.skipped, null);
    assert.ok(runBody.result, 'Expected run result payload');
    assert.equal(runBody.result.source, 'pluginManager');
    assert.equal(runBody.result.checked, 2);
    assert.equal(runBody.result.updatable, 2);
    assert.deepEqual(runBody.result.scope, { mode: 'allowlist', eligible: 2, excluded: 4 });
    assert.deepEqual(runBody.result.applied, []);
    assert.deepEqual(runBody.result.failed, []);

    const expectedChecked = ['@dsh-ci-fixture/plugin-c', '@dsh-ci-fixture/plugin-e'];
    const skippedNames = (runBody.result.skipped || []).map((item) => item.name).sort();
    assert.deepEqual(skippedNames, expectedChecked);
    for (const item of runBody.result.skipped || []) {
      assert.equal(item.reason, 'autoApply=false');
    }

    const logEntries = await host.readHostLogEntries();
    const checkedLogs = logEntries.filter((entry) => entry.event === 'checked');
    assert.equal(checkedLogs.length, 1, `Expected exactly 1 checked log entry, got ${checkedLogs.length}`);
    assert.equal(checkedLogs[0].data?.checked, 2);
    assert.equal(checkedLogs[0].data?.updatable, 2);
    assert.equal(checkedLogs[0].data?.applied, 0);
    assert.equal(checkedLogs[0].data?.failed, 0);
    assert.equal(logEntries.filter((entry) => entry.event === 'native-list-failed').length, 0);
    assert.equal(logEntries.filter((entry) => entry.event === 'fix-start').length, 0);
    assert.equal(logEntries.filter((entry) => entry.event === 'updated').length, 0);

    const statusAfter = await page.evaluate(async () => {
      const res = await fetch('/dsh-auto-update/status', {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      return res.json();
    });
    assert.equal(statusAfter.running, false);
    assert.equal(statusAfter.fix.running, false);

    const profileAfter = await host.readDiskProfileState();
    for (const pkg of FIXTURE_PACKAGES) {
      assert.equal(profileAfter.installedVersions[pkg.name], '1.0.0');
      assert.equal(profileAfter.bundles.includes(pkg.name), pkg.initialEnabled);
    }

    await waitForNoInFlight(10_000, 'B09 post-run status verification request did not settle');
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), 1);
    assert.equal(countCompleted('/dsh-auto-update/run', 'POST'), 1);
    assert.equal(countFailed('/dsh-auto-update/run', 'POST'), 0, `Unexpected API failures after authentication: ${failedApiDetails()}`);
    assert.equal(countInFlight('/dsh-auto-update/run', 'POST'), 0, `Unexpected in-flight /run requests: ${inFlightApiDetails('/dsh-auto-update/run', 'POST')}`);
    assert.equal(countIssued('/dsh-auto-update/fix', 'POST'), 0);
    assert.equal(countFailed(), 0, `Unexpected API failures after authentication: ${failedApiDetails()}`);
    assert.equal(countInFlight(), 0, `Unexpected in-flight API requests: ${inFlightApiDetails()}`);
    assert.deepEqual(registry.getQueriedPackages('quiet'), []);
    assert.deepEqual(registry.getQueriedPackages('preview'), []);
    assert.deepEqual(registry.getQueriedPackages('check'), expectedChecked);
    assert.deepEqual(registry.getQueriedPackages('post-check'), []);
    assert.deepEqual(registry.getUnexpectedQueries(), []);
    assert.deepEqual(registry.getTarballDownloads(), []);
    assert.deepEqual(registry.getViolations(), []);

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(
      consoleErrors.filter((msg) => !/Failed to load resource/.test(msg)),
      [],
      `Unexpected console errors: ${redactSafe(JSON.stringify(consoleErrors))}`,
    );
  });
});
