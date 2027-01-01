import { test, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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

async function openPluginSettingsPage(page) {
  const sectionBtn = page.getByRole('button', { name: /插件自动更新/ }).first();
  if (!(await sectionBtn.isVisible().catch(() => false))) {
    const settingsBtn = page.getByRole('button', { name: /设置|Settings/i }).first();
    if (await settingsBtn.isVisible().catch(() => false)) {
      await settingsBtn.click();
    } else {
      await page.keyboard.press('Control+,');
    }
    await expect(sectionBtn).toBeVisible({ timeout: 15000 });
  }
  await sectionBtn.click();
  await expect(page.getByText('检查时机', { exact: true })).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('更新范围', { exact: true })).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('更新范围预览', { exact: true })).toBeVisible({ timeout: 15000 });
}

test.describe.serial('UI-4B-1 real DSH Web feasibility', () => {
  let registry = null;
  let host = null;
  let hostController = null;
  let context = null;
  let page = null;
  let apiSeq = 0;
  let onRunResponseBoundary = null;
  let runBoundaryCrossed = false;
  const pageErrors = [];
  const consoleErrors = [];
  const apiRecords = [];
  const apiByRequest = new Map();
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
    apiRecords.filter((item) => matchApi(item, pathname, method) && (item.state === 'failed' || (item.status !== null && item.status >= 400))).length;
  const countInFlight = (pathname, method) =>
    apiRecords.filter((item) => matchApi(item, pathname, method) && item.state === 'in-flight').length;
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

    await openPluginSettingsPage(page);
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
    await expect.poll(() => countInFlight(), { timeout: 15_000 }).toBe(0);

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

    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), 0);
    assert.equal(countIssued('/dsh-auto-update/fix', 'POST'), 0);
    assert.equal(countFailed(), 0);
    assert.equal(countInFlight(), 0);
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

    await expect(page.getByText(/2 个参与检查 · 4 个跳过/)).toBeVisible();
    await page.getByRole('button', { name: /查看插件详情/ }).click();
    for (const pkg of FIXTURE_PACKAGES) {
      await expect(page.getByText(pkg.name, { exact: true }).first()).toBeVisible();
    }

    await expect.poll(() => countInFlight(), { timeout: 15_000 }).toBe(0);
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), 0);
    assert.equal(countIssued('/dsh-auto-update/fix', 'POST'), 0);
    assert.equal(countFailed(), 0);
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
    const statusBeforeSave = countIssued('/dsh-auto-update/status', 'GET');
    const previewBeforeSave = countIssued('/dsh-auto-update/scope/preview', 'POST');

    const saveBtn = page.getByRole('button', { name: '保存', exact: true });
    const runBtn = page.getByRole('button', { name: '立即检查', exact: true });
    await saveBtn.click();

    await expect.poll(() => countCompleted('/dsh-auto-update/config', 'POST'), { timeout: 15_000 }).toBe(cfgBeforeSave + 1);
    const saveRecord = latestCompleted('/dsh-auto-update/config', 'POST');
    assert.ok(saveRecord && saveRecord.status === 200 && saveRecord.json?.ok === true, 'Expected save HTTP 200 ok=true');

    // Wait until post-save status refresh, preview refresh, and button unlock all settle.
    await expect.poll(() => countCompleted('/dsh-auto-update/status', 'GET'), { timeout: 15_000 }).toBeGreaterThanOrEqual(statusBeforeSave + 1);
    await expect.poll(() => countCompleted('/dsh-auto-update/scope/preview', 'POST'), { timeout: 15_000 }).toBeGreaterThanOrEqual(previewBeforeSave + 1);
    await expect.poll(() => countInFlight(), { timeout: 15_000 }).toBe(0);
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
    assert.equal(logsBeforeRun.filter((entry) => entry.event === 'checked').length, 0);
    assert.equal(logsBeforeRun.filter((entry) => entry.event === 'fix-start').length, 0);
    assert.equal(logsBeforeRun.filter((entry) => entry.event === 'updated').length, 0);
    assert.equal(countIssued('/dsh-auto-update/config', 'POST'), cfgBeforeSave + 1);
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), 0);
    assert.equal(countIssued('/dsh-auto-update/fix', 'POST'), 0);
    assert.equal(countFailed(), 0);
    assert.equal(countInFlight(), 0);
    assert.deepEqual(registry.getQueriedPackages('preview'), []);
    assert.deepEqual(registry.getViolations(), []);

    registry.setPhase('check', { allowTarball100: false });
    runBoundaryCrossed = false;
    onRunResponseBoundary = () => {
      runBoundaryCrossed = true;
      registry.setPhase('post-check', { allowTarball100: false });
    };
    const statusBeforeRun = countIssued('/dsh-auto-update/status', 'GET');
    const logBeforeRun = countIssued('/dsh-auto-update/log', 'GET');
    const previewBeforeRun = countIssued('/dsh-auto-update/scope/preview', 'POST');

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
    await expect.poll(() => countInFlight(), { timeout: 15_000 }).toBe(0);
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

    await expect.poll(() => countInFlight(), { timeout: 10_000 }).toBe(0);
    assert.equal(countIssued('/dsh-auto-update/run', 'POST'), 1);
    assert.equal(countCompleted('/dsh-auto-update/run', 'POST'), 1);
    assert.equal(countFailed('/dsh-auto-update/run', 'POST'), 0);
    assert.equal(countInFlight('/dsh-auto-update/run', 'POST'), 0);
    assert.equal(countIssued('/dsh-auto-update/fix', 'POST'), 0);
    assert.equal(countFailed(), 0);
    assert.equal(countInFlight(), 0);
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
