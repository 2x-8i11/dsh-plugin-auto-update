import { test as base, expect } from '@playwright/test';
import { join } from 'node:path';
import {
  browserHost, catalog, config, httpError, missing, pkg, plugin, preview, runResult, scope, status,
} from './browser-host.mjs';

const test = base.extend({
  host: async ({ page, context }, use, info) => {
    const host = await browserHost(page, context);
    let failures = [];
    try {
      await use(host);
    } finally {
      failures = host.finish();
      if (process.env.UI4A_FAILURES && (failures.length || info.status !== info.expectedStatus) && !page.isClosed()) {
        await page.screenshot({ path: join(process.env.UI4A_FAILURES, 'test-' + info.testId + '.png'), timeout: 3000 })
          .catch(error => console.warn('Could not capture failure screenshot:', error.message));
      }
    }
    expect(failures, 'Unexpected requests or rendering errors').toEqual([]);
  },
});

test.use({
  browserName: 'chromium',
  headless: true,
  serviceWorkers: 'block',
  viewport: { width: 1440, height: 900 },
  launchOptions: {
    executablePath: process.env.UI4A_CHROMIUM_PATH,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND'],
  },
});

const button = (dom, name) => dom.getByRole('button', { name, exact: typeof name === 'string' });
const tx = (dom, value) => dom.getByText(value, { exact: typeof value === 'string' });
const switchFor = (page, name) => page.getByRole('switch', { name });
const all = '全选当前列表';
const none = '取消全选当前列表';
const old = '@fixture/retired';
const unsupported = '@fixture/workspace';
const current = (host, path) => host.records(path).at(-1);
const previews = host => host.records('/scope/preview').length;
const runCounts = host => ['/config', '/run'].map(path => host.records(path).length);
const summary = (page, included, excluded) => tx(page, new RegExp(included + ' 个参与检查 · ' + excluded + ' 个跳过'));
const scopeMode = page => page.getByRole('combobox').filter({ has: page.locator('option[value="all"]') });
const detail = page => button(page, /插件详情/);
const refresh = page => button(page, '刷新更新范围预览');
const manage = (page, list = '白名单') => button(page, '管理' + list);
const modal = (page, list = '白名单') => page.getByRole('dialog', { name: '管理' + list });
const search = dialog => dialog.getByRole('textbox', { name: '搜索插件名称或完整包名' });
const check = (dialog, name) => dialog.getByRole('checkbox', { name: new RegExp(name.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&')) });
const cooldown = page => page.locator('input[type=number][max="720"]');
const confirmation = page => page.getByRole('dialog', { name: '保存设置并检查更新？' });

async function dirty(page, value = true) {
  for (const position of ['top', 'bottom']) {
    await expect(page.locator('[data-unsaved-notice="' + position + '"]')).toHaveCount(value ? 1 : 0);
  }
}

async function settledPreview(page, included = 6, excluded = 0) {
  await expect(summary(page, included, excluded)).toBeVisible();
  await expect(refresh(page)).toBeEnabled();
}

async function screenshot(page, name, fullPage = false) {
  if (!process.env.UI4A_SCREENSHOTS) return;
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await page.screenshot({ path: join(process.env.UI4A_SCREENSHOTS, name + '.png'), fullPage, animations: 'disabled' });
}

function entries(letters) {
  return Array.from(letters, pkg);
}

// Each row fixes the expected membership and reason for A–F in server order.
const matrix = [
  ['all', false, false, 'ABCDEF', ['all', 'all', 'all', 'all', 'all', 'all']],
  ['enabled', false, false, 'ABC', ['enabled', 'enabled', 'enabled', 'disabled', 'disabled', 'disabled']],
  ['enabled', true, false, 'ABCE', ['enabled', 'enabled', 'allowlist', 'disabled', 'allowlist', 'disabled']],
  ['enabled', false, true, 'AC', ['enabled', 'blocklist', 'enabled', 'disabled', 'disabled', 'blocklist']],
  ['enabled', true, true, 'ACE', ['enabled', 'blocklist', 'allowlist', 'disabled', 'allowlist', 'blocklist']],
  ['allowlist', true, true, 'CE', ['not-allowlisted', 'not-allowlisted', 'allowlist', 'not-allowlisted', 'allowlist', 'not-allowlisted']],
  ['blocklist', true, true, 'ACDE', ['all', 'blocklist', 'all', 'all', 'all', 'blocklist']],
];
const matrixScope = (mode, includeEnabled, excludeEnabled) => scope({
  mode, includeEnabled, excludeEnabled, include: entries('CE'), exclude: entries('BF'),
});
const matrixResponse = ([, , , selected, reasons]) => preview(Array.from('ABCDEF', (letter, i) =>
  plugin(letter, { included: selected.includes(letter), reason: reasons[i] })));

test('A01 registers both slots and renders configuration, cards and logs', async ({ host, page }) => {
  const registration = await host.mount();
  expect(registration).toEqual({
    id: '@aaayeaaa-p1ws/dsh-plugin-auto-update', dependencies: ['slots'],
    injected: ['shell.overlay', 'settings.section'],
    slots: [
      { name: 'shell.overlay', id: 'dsh-auto-update-popup', order: 62, label: undefined },
      { name: 'settings.section', id: 'dsh-auto-update-settings', order: 63, label: '插件自动更新' },
    ],
  });
  await settledPreview(page);
  await expect(page.locator('main section > :first-child')).toHaveText(['插件自动更新', '检查时机', '更新范围', '行为', '操作']);
  await expect(tx(page, '更新日志')).toBeVisible();
  await expect(tx(page, /合成日志：检查完成/)).toBeVisible();
  await expect(page.getByRole('combobox').filter({ has: page.locator('option[value="startup"]') })).toHaveValue('startup');
  await expect(cooldown(page)).toHaveValue('6');
  await expect(tx(page, /当前 profile 值：6 小时/)).toBeVisible();
  await expect(switchFor(page, '启用自动检查')).toBeChecked();
  await expect(switchFor(page, '发现更新就自动安装')).toBeChecked();
  await expect(switchFor(page, '开机弹窗汇报结果')).toBeChecked();
  await dirty(page, false);
  expect(host.requests.map(({ path }) => path)).toEqual(['/status', '/log', '/scope/preview']);
  expect(current(host, '/log').query).toBe('?limit=40');
  expect(current(host, '/scope/preview').body).toEqual({ updateScope: scope() });
  await screenshot(page, 'S01-settings-dark', true);
});

test('A01 failed config prevents operations until retry', async ({ host, page }) => {
  host.next('/status', httpError(500, '合成配置读取失败'));
  await host.mount();
  await expect(tx(page, '合成配置读取失败')).toBeVisible();
  await expect(button(page, '保存')).toHaveCount(0);
  await expect(button(page, '立即检查')).toHaveCount(0);
  expect(previews(host)).toBe(0);
  expect(runCounts(host)).toEqual([0, 0]);
  await button(page, '重新加载').click();
  await settledPreview(page);
  await expect(button(page, '保存')).toBeEnabled();
  await expect(button(page, '立即检查')).toBeEnabled();
  expect(host.records('/status')).toHaveLength(2);
});

for (const row of matrix) {
  const [mode, inc, exc, selected] = row;
  test('A02 seven combinations: ' + [mode, inc, exc].join('/'), async ({ host, page }) => {
    const updateScope = matrixScope(mode, inc, exc);
    await host.mount({ config: config({ updateScope }), preview: matrixResponse(row) });
    await settledPreview(page, selected.length, 6 - selected.length);
    expect(host.records('/scope/preview').map(record => record.body)).toEqual([{ updateScope }]);
    const locked = mode !== 'enabled';
    for (const [name, checked] of [['白名单', locked ? mode === 'allowlist' : inc], ['黑名单', locked ? mode === 'blocklist' : exc]]) {
      const toggle = switchFor(page, new RegExp(name + '开关'));
      if (locked) {
        await expect(toggle).toBeDisabled();
        await expect(toggle).toHaveAttribute('title', '由当前模式决定');
      } else {
        await expect(toggle).toBeEnabled();
      }
      await expect(toggle).toHaveAttribute('aria-checked', String(checked));
      await expect(manage(page, name)).toBeEnabled();
    }
    await detail(page).click();
    const group = tx(page, '参与检查（' + selected.length + '）').locator('..');
    await expect(group.getByText(/^@fixture\/plugin-/)).toHaveText(entries(selected));
    if (selected.length < 6) {
      const skipped = tx(page, '跳过检查（' + (6 - selected.length) + '）').locator('..');
      await expect(skipped.getByText(/^@fixture\/plugin-/)).toHaveText(entries(Array.from('ABCDEF').filter(letter => !selected.includes(letter)).join('')));
    }
  });
}

test('A02 switching modes retains preferences and empty lists remain editable', async ({ host, page }) => {
  const updateScope = scope({ mode: 'enabled', includeEnabled: true, excludeEnabled: true });
  const enabled = matrixResponse(matrix[1]);
  await host.mount({ config: config({ updateScope }), preview: enabled });
  await settledPreview(page, 3, 3);
  await expect(tx(page, /白名单为空，不会额外加入/)).toBeVisible();
  await expect(tx(page, /黑名单为空，不会额外排除/)).toBeVisible();
  host.reply('/scope/preview', preview(catalog.map(item => ({ ...item, included: false, reason: 'not-allowlisted' }))));
  await scopeMode(page).selectOption('allowlist');
  await settledPreview(page, 0, 6);
  await expect(tx(page, /白名单为空，当前不会检查任何插件/)).toBeVisible();
  expect(current(host, '/scope/preview').body).toEqual({ updateScope: { ...updateScope, mode: 'allowlist' } });
  host.reply('/scope/preview', preview(catalog));
  await scopeMode(page).selectOption('blocklist');
  await settledPreview(page);
  await expect(tx(page, /黑名单为空，当前将检查全部/)).toBeVisible();
  await scopeMode(page).selectOption('enabled');
  await settledPreview(page, 3, 3);
  expect(current(host, '/scope/preview').body).toEqual({ updateScope });
  await expect(switchFor(page, '白名单开关')).toBeChecked();
  await expect(switchFor(page, '黑名单开关')).toBeChecked();
  host.reply('/scope/preview', enabled);
  await switchFor(page, '白名单开关').click();
  await expect.poll(() => previews(host)).toBe(5);
  expect(current(host, '/scope/preview').body).toEqual({ updateScope: { ...updateScope, includeEnabled: false } });
  await manage(page).click();
  await expect(modal(page)).toBeVisible();
});

test('A03 renders collapsed details, fallbacks, refresh and retry', async ({ host, page }) => {
  const updateScope = scope({ mode: 'enabled', include: [old] });
  const details = [
    plugin('C', { reason: 'enabled' }),
    { name: pkg('a'), included: true, reason: 'future-reason' },
    plugin('D', { included: false, reason: 'disabled' }),
    plugin('F', { included: false, enabled: null, reason: 'unknown-state' }),
  ];
  const payload = preview(details, [missing(old, 'include')]);
  delete payload.total;
  delete payload.included;
  delete payload.excluded;
  await host.mount({ config: config({ updateScope }), preview: payload });
  await settledPreview(page, 2, 2);
  await expect(tx(page, /1 个未安装/)).toBeVisible();
  await expect(tx(page, /1 个插件无法确定启用状态/)).toBeVisible();
  await expect(detail(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(tx(page, old)).toHaveCount(0);
  await detail(page).click();
  await expect(tx(page, '参与检查（2）').locator('..').getByText(/^@fixture\/plugin-/)).toHaveText(entries('CA'));
  await expect(tx(page, '跳过检查（2）').locator('..').getByText(/^@fixture\/plugin-/)).toHaveText(entries('DF'));
  await expect(tx(page, /v1\.2\.3 · 已启用/)).toBeVisible();
  await expect(tx(page, /v1\.2\.3 · 已停用/)).toBeVisible();
  await expect(tx(page, /v1\.2\.3 · 状态未知/)).toBeVisible();
  for (const reason of [/已在 DSH 中启用/, /已在 DSH 中停用/, /无法确定启用状态，已跳过$/, /future-reason|未知原因|未知规则/]) {
    await expect(tx(page, reason).first()).toBeVisible();
  }
  await expect(tx(page, '未安装（1）').locator('..').getByText(old, { exact: true })).toBeVisible();
  await screenshot(page, 'S03-preview-expanded', true);
  await detail(page).click();
  expect(previews(host)).toBe(1);
  host.reply('/scope/preview', { ...payload, included: 2 });
  await refresh(page).click();
  await expect.poll(() => previews(host)).toBe(2);
  await settledPreview(page, 2, 2);
  host.reply('/scope/preview', preview([]));
  await refresh(page).click();
  await expect(tx(page, '当前没有支持更新的已安装插件。')).toBeVisible();
  host.reply('/scope/preview', preview([plugin('D', { included: false, reason: 'disabled' })]));
  await refresh(page).click();
  await expect(tx(page, '当前更新范围内没有需要检查的插件。')).toBeVisible();
  host.next('/scope/preview', { abort: 'failed' });
  await refresh(page).click();
  await expect(tx(page, /^更新范围预览失败/)).toBeVisible();
  await expect(summary(page, 0, 1)).toHaveCount(0);
  await button(page, '重新加载').click();
  await settledPreview(page, 2, 2);
  expect(previews(host)).toBe(6);
});

test('A04 list grouping and temporary edits survive cancel and simulated reinstall', async ({ host, page }) => {
  const updateScope = matrixScope('all', false, false);
  updateScope.include.push(old, unsupported);
  const unsorted = [catalog[5], catalog[4], catalog[3], catalog[2], catalog[1], catalog[0]];
  await host.mount({ config: config({ updateScope }), preview: preview(unsorted, [missing(old, 'include')]) });
  await settledPreview(page);
  await expect(tx(page, '白名单（4）')).toBeVisible();
  await expect(tx(page, '黑名单（2）')).toBeVisible();
  await manage(page).click();
  let dialog = modal(page);
  await expect(dialog).toBeVisible();
  await expect(tx(dialog, /当前模式未使用白名单。可以提前编辑/)).toBeVisible();
  const boxes = dialog.getByRole('checkbox');
  const order = await boxes.evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
  expect(order.map(label => label.match(/plugin-([a-f])/)[1]).join('')).toBe('ceadbf');
  await expect(check(dialog, pkg('b'))).toBeDisabled();
  await expect(tx(dialog, '已在黑名单')).toHaveCount(2);
  await expect(tx(dialog, '当前不支持更新（1）')).toBeVisible();
  await expect(tx(dialog, '未安装（1）')).toBeVisible();
  await expect(tx(dialog, '已选择 4 项')).toBeVisible();
  await screenshot(page, 'S04-allowlist-dialog');
  await check(dialog, pkg('a')).check();
  expect(await boxes.evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')))).toEqual(order);
  await button(dialog, '移除未安装插件 ' + old).click();
  await expect(tx(dialog, old)).toHaveCount(0);
  await expect(tx(page, '白名单（4）')).toBeVisible();
  await dirty(page, false);
  await button(dialog, '取消').click();
  expect(previews(host)).toBe(1);
  await manage(page, '黑名单').click();
  dialog = modal(page, '黑名单');
  await expect(check(dialog, pkg('c'))).toBeDisabled();
  await expect(tx(dialog, '已在白名单')).toHaveCount(2);
  await screenshot(page, 'S05-blocklist-conflict');
  await button(dialog, '取消').click();
  await manage(page).click();
  dialog = modal(page);
  await expect(tx(dialog, old)).toBeVisible();
  await expect(check(dialog, pkg('a'))).not.toBeChecked();
  await button(dialog, '确定').click();
  expect(previews(host)).toBe(1);
  host.reply('/scope/preview', preview([...unsorted, plugin('G', { name: old, title: '已重装测试插件' })]));
  await refresh(page).click();
  await settledPreview(page, 7, 0);
  await manage(page).click();
  await expect(check(dialog, old)).toBeChecked();
  await expect(tx(dialog, '未安装（1）')).toHaveCount(0);
  await check(dialog, old).uncheck();
  host.reply('/scope/preview', preview([...unsorted, plugin('G', { name: old, title: '已重装测试插件' })]));
  await button(dialog, '确定').click();
  await expect.poll(() => previews(host)).toBe(3);
  expect(current(host, '/scope/preview').body.updateScope.include).toEqual([...entries('CE'), unsupported]);
  await expect(tx(page, '白名单（3）')).toBeVisible();
  await dirty(page);
});

const largeCatalog = size => Array.from({ length: size }, (_, i) => {
  const suffix = String(i + 1).padStart(3, '0');
  return plugin('A', { name: '@fixture/batch-' + suffix, title: 'Batch 插件 ' + suffix });
});

test('A05 filter and batch include offscreen matches, preserve hidden and conflicting rows, and permit transfer', async ({ host, page }) => {
  const batch = largeCatalog(50);
  const updateScope = scope({ include: [pkg('c'), old], exclude: [batch[0].name, pkg('b')] });
  const fixture = preview([...catalog, ...batch], [missing(old, 'include')]);
  await host.mount({ config: config({ updateScope }), preview: fixture });
  await settledPreview(page, 56, 0);
  await manage(page).click();
  const dialog = modal(page);
  await search(dialog).fill('测试插件 C');
  await expect(dialog.getByRole('checkbox')).toHaveCount(1);
  await expect(check(dialog, pkg('c'))).toBeChecked();
  await search(dialog).fill('@FIXTURE/PLUGIN-D');
  await expect(check(dialog, pkg('d'))).toBeVisible();
  await search(dialog).fill('无匹配项');
  await expect(tx(dialog, '没有找到匹配的插件。')).toBeVisible();
  await expect(button(dialog, all)).toBeDisabled();
  await button(dialog, '清空搜索').click();
  await expect(dialog.getByRole('checkbox')).toHaveCount(56);
  await search(dialog).fill('bAtCh');
  await expect(dialog.getByRole('checkbox')).toHaveCount(50);
  await expect(tx(dialog, '找到 50 个 · 共选择 2 项')).toBeVisible();
  const last = check(dialog, batch.at(-1).name);
  await expect(last).not.toBeInViewport();
  await button(dialog, all).click();
  await expect(last).toBeChecked();
  await expect(tx(dialog, '找到 50 个 · 共选择 51 项')).toBeVisible();
  await expect(check(dialog, batch[0].name)).toBeDisabled();
  await expect(check(dialog, batch[0].name)).not.toBeChecked();
  await button(dialog, none).click();
  await expect(last).not.toBeChecked();
  await button(dialog, '清空搜索').click();
  await expect(check(dialog, pkg('c'))).toBeChecked();
  await expect(tx(dialog, old)).toBeVisible();
  expect(previews(host)).toBe(1);
  await button(dialog, '确定').click();
  expect(previews(host)).toBe(1);

  await manage(page, '黑名单').click();
  const block = modal(page, '黑名单');
  await check(block, pkg('b')).uncheck();
  await button(block, '确定').click();
  await expect.poll(() => previews(host)).toBe(2);
  await settledPreview(page, 56, 0);
  expect(current(host, '/scope/preview').body.updateScope.exclude).toEqual([batch[0].name]);
  await manage(page).click();
  await expect(check(dialog, pkg('b'))).toBeEnabled();
  await check(dialog, pkg('b')).check();
  await button(dialog, '确定').click();
  await expect.poll(() => previews(host)).toBe(3);
  expect(current(host, '/scope/preview').body.updateScope).toEqual({
    ...updateScope, include: [pkg('c'), old, pkg('b')], exclude: [batch[0].name],
  });
});

async function trackFocus(page, locator) {
  await locator.evaluate(target => {
    window.ui4aFocusCount = 0;
    document.addEventListener('focusin', event => {
      if (event.target === target) window.ui4aFocusCount++;
    });
  });
  return () => page.evaluate(() => window.ui4aFocusCount);
}

test('A06 list dialog keyboard loop skips disabled controls and restores focus once', async ({ host, page }) => {
  await host.mount({ config: config({ updateScope: matrixScope('all', false, false) }) });
  await settledPreview(page);
  const trigger = manage(page);
  await trigger.focus();
  const focusCount = await trackFocus(page, trigger);
  for (const [i, action] of ['Escape', '关闭', '取消', '确定'].entries()) {
    await page.keyboard.press('Enter');
    const dialog = modal(page);
    await expect(search(dialog)).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(button(dialog, '关闭')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(button(dialog, '确定')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(button(dialog, '关闭')).toBeFocused();
    const visited = [];
    for (let tab = 0; tab < 14; tab++) {
      await page.keyboard.press('Tab');
      visited.push(await page.evaluate(() => ({
        inside: Boolean(document.activeElement.closest('[role=dialog]')),
        disabled: document.activeElement.matches(':disabled'),
        label: document.activeElement.getAttribute('aria-label'),
      })));
    }
    expect(visited.every(item => item.inside && !item.disabled)).toBe(true);
    expect(visited.some(item => item.label?.includes(pkg('b')))).toBe(false);
    await check(dialog, pkg('a')).focus();
    await page.keyboard.press('Space');
    if (action === 'Escape') await page.keyboard.press('Escape');
    else {
      await button(dialog, action).focus();
      await page.keyboard.press('Enter');
    }
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await focusCount()).toBe(i + 1);
    await dirty(page, action === '确定');
  }
  await expect.poll(() => previews(host)).toBe(2);
  expect(runCounts(host)).toEqual([0, 0]);
});

test('A06 confirmation keyboard loop, Escape and close restore focus', async ({ host, page }) => {
  await host.mount();
  await settledPreview(page);
  await switchFor(page, '启用自动检查').click();
  const trigger = button(page, '立即检查');
  await trigger.focus();
  const focusCount = await trackFocus(page, trigger);
  for (const [i, action] of ['Escape', '关闭', '取消'].entries()) {
    await page.keyboard.press('Enter');
    const dialog = confirmation(page);
    await expect(button(dialog, '取消')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(button(dialog, '关闭')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(button(dialog, '保存并检查')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(button(dialog, '关闭')).toBeFocused();
    if (action === 'Escape') await page.keyboard.press('Escape');
    else {
      await button(dialog, action).focus();
      await page.keyboard.press('Enter');
    }
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await focusCount()).toBe(i + 1);
    await dirty(page);
    expect(runCounts(host)).toEqual([0, 0]);
  }
});

for (const kind of ['list', 'confirmation']) {
  test('A06 backdrop keeps the ' + kind + ' dialog open and traps keyboard focus', async ({ host, page }) => {
    await host.mount();
    await settledPreview(page);
    if (kind === 'confirmation') await switchFor(page, '启用自动检查').click();
    const trigger = kind === 'list' ? manage(page) : button(page, '立即检查');
    const dialog = kind === 'list' ? modal(page) : confirmation(page);
    await trigger.click();
    await expect(kind === 'list' ? search(dialog) : button(dialog, '取消')).toBeFocused();
    await page.mouse.click(2, 2);
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.locator(':focus'), 'Focus must stay in the open dialog after a backdrop click').toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(runCounts(host)).toEqual([0, 0]);
  });
}

for (const hours of [null, 0, 6]) {
  test('A07 preserves cooldown on list-only save: ' + hours, async ({ host, page }) => {
    const settings = config({ cooldownHours: hours, updateScope: scope({ include: entries('CA') }) });
    await host.mount({ config: settings });
    await settledPreview(page);
    await expect(cooldown(page)).toHaveValue(String(hours ?? 6));
    const auto = switchFor(page, '启用自动检查');
    await auto.click();
    await dirty(page);
    await auto.click();
    await dirty(page, false);
    const trigger = manage(page);
    await trigger.click();
    const dialog = modal(page);
    await check(dialog, pkg('c')).uncheck();
    await check(dialog, pkg('c')).check();
    await button(dialog, '确定').click();
    await dirty(page, false);
    expect(previews(host)).toBe(1);
    await trigger.click();
    await check(dialog, pkg('b')).check();
    await button(dialog, '取消').click();
    await dirty(page, false);
    expect(previews(host)).toBe(1);
    await trigger.click();
    await check(dialog, pkg('b')).check();
    await button(dialog, '确定').click();
    await dirty(page);
    await expect.poll(() => previews(host)).toBe(2);
    await button(page, '刷新').click();
    await expect.poll(() => host.records('/log').length).toBe(2);
    await dirty(page);
    expect(previews(host)).toBe(2);
    await button(page, '保存').click();
    await expect(button(page, '保存')).toBeEnabled();
    await dirty(page, false);
    expect(runCounts(host)).toEqual([1, 0]);
    expect(current(host, '/config').body).toEqual({
      ...settings, updateScope: { ...settings.updateScope, include: entries('CAB') },
    });
    await expect.poll(() => previews(host)).toBe(3);
  });
}

test('A07 typing the profile value explicitly is a persisted change', async ({ host, page }) => {
  await host.mount();
  await settledPreview(page);
  await cooldown(page).fill('7');
  await cooldown(page).fill('6');
  await dirty(page);
  expect(previews(host)).toBe(1);
  await button(page, '保存').click();
  await dirty(page, false);
  expect(current(host, '/config').body.cooldownHours).toBe(6);
  await expect(tx(page, '已保存，冷静期已同步到当前 profile')).toBeVisible();
});

test('A08 direct check and invalid draft use the expected request counts', async ({ host, page }) => {
  await host.mount();
  await settledPreview(page);
  await button(page, '立即检查').click();
  await expect(tx(page, '检查 6 个，更新 0 个，失败 0 个')).toBeVisible();
  await expect.poll(() => previews(host)).toBe(2);
  expect(runCounts(host)).toEqual([0, 1]);
  expect(current(host, '/run').body).toEqual({});
  await cooldown(page).fill('721');
  await button(page, '立即检查').click();
  expect(runCounts(host)).toEqual([0, 1]);
  await button(confirmation(page), '保存并检查').click();
  await expect(tx(page, /冷静期需填写 0–720/)).toBeVisible();
  expect(runCounts(host)).toEqual([0, 1]);
  expect(previews(host)).toBe(2);
  await dirty(page);
});

test('A08 canonical save occurs before check and survives a check failure', async ({ host, page }) => {
  const updateScope = matrixScope('enabled', true, true);
  await host.mount({ config: config({ updateScope }), preview: matrixResponse(matrix[4]) });
  await settledPreview(page, 3, 3);
  await switchFor(page, '发现更新就自动安装').click();
  const trigger = button(page, '立即检查');
  await trigger.click();
  const dialog = confirmation(page);
  for (const value of ['跟随 DSH 启用状态', '3 个插件', '只检查，不安装']) {
    await expect(tx(dialog, value)).toBeVisible();
  }
  await screenshot(page, 'S06-save-confirm');
  expect(runCounts(host)).toEqual([0, 0]);
  await button(dialog, '取消').click();
  await dirty(page);
  expect(runCounts(host)).toEqual([0, 0]);

  const canonical = config({ updateScope: matrixScope('allowlist', true, true), autoApply: false, cooldownHours: 8 });
  host.reply('/config', { ok: true, config: canonical });
  host.reply('/scope/preview', matrixResponse(matrix[5]));
  host.reply('/run', { ok: false, error: '合成检查拒绝' });
  await trigger.click();
  await button(dialog, '保存并检查').click();
  await expect(tx(page, /设置已保存，但检查失败：合成检查拒绝/)).toBeVisible();
  await settledPreview(page, 2, 4);
  await dirty(page, false);
  await expect(scopeMode(page)).toHaveValue('allowlist');
  await expect(cooldown(page)).toHaveValue('8');
  expect(runCounts(host)).toEqual([1, 1]);
  expect(current(host, '/config').body).toEqual(config({ updateScope, autoApply: false }));
  expect(host.requests.map(request => request.path).slice(3)).toEqual(['/config', '/run', '/status', '/log', '/scope/preview']);
});

test('A08 confirmation suppresses previous counts during load and on error', async ({ host, page }) => {
  await host.mount();
  await settledPreview(page);
  const release = host.hold('/scope/preview');
  await scopeMode(page).selectOption('enabled');
  await expect.poll(() => previews(host)).toBe(2);
  const trigger = button(page, '立即检查');
  const dialog = confirmation(page);
  await trigger.click();
  await expect(tx(dialog, /正在获取预览|预览暂不可用或已过期/)).toBeVisible();
  await expect(tx(dialog, '6 个插件')).toHaveCount(0);
  release({ ok: false, error: '宿主不可用' }, 503);
  await expect(tx(dialog, /当前无法获取预览/)).toBeVisible();
  await expect(tx(dialog, '6 个插件')).toHaveCount(0);
  await expect(tx(dialog, '发现更新后自动安装')).toBeVisible();
  await button(dialog, '取消').click();
  expect(runCounts(host)).toEqual([0, 0]);
});

for (const lateFailure of [false, true]) {
  test('A09 StrictMode and no AbortController ignore a late ' + (lateFailure ? 'failure' : 'success'), async ({ host, page }) => {
    const release = host.hold('/scope/preview');
    host.reply('/scope/preview', matrixResponse(matrix[1]));
    await host.mount({ strict: true, withoutAbortController: true });
    await expect.poll(() => previews(host)).toBe(1);
    await expect.poll(() => host.records('/status').length).toBe(2);
    await expect.poll(() => host.records('/log').length).toBe(2);
    await scopeMode(page).selectOption('enabled');
    await settledPreview(page, 3, 3);
    const late = page.waitForResponse(response => response.url().endsWith('/scope/preview'));
    release(lateFailure ? { ok: false, error: '旧预览失败' } : preview(catalog), lateFailure ? 500 : 200);
    await (await late).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await settledPreview(page, 3, 3);
    await expect(summary(page, 6, 0)).toHaveCount(0);
    await expect(tx(page, /旧预览失败/)).toHaveCount(0);
    expect(host.records('/scope/preview').map(record => record.body.updateScope.mode)).toEqual(['all', 'enabled']);
    await dirty(page);
  });
}

const invalidPreviews = [
  ['contradictory totals', data => ({ ...data, total: 7, included: 2, excluded: 4 })],
  ['balanced totals contradict plugin details', data => ({ ...data, included: 5, excluded: 1 })],
  ['one invalid count', ({ plugins, uninstalled }) => ({ ok: true, plugins, uninstalled, excluded: '0' })],
  ['wrong included integer alone', ({ plugins, uninstalled }) => ({ ok: true, plugins, uninstalled, included: 5 })],
  ['wrong excluded integer alone', ({ plugins, uninstalled }) => ({ ok: true, plugins, uninstalled, excluded: 1 })],
  ['nonboolean included', data => ({ ...data, plugins: [{ ...data.plugins[0], included: 1 }, ...data.plugins.slice(1)] })],
  ['wrong list for missing package', data => ({ ...data, uninstalled: [missing(old, 'exclude')] })],
  ['missing package outside both lists', data => ({ ...data, uninstalled: [missing('@fixture/unlisted', 'include')] })],
];

for (const [label, invalid] of invalidPreviews) {
  test('A09 rejects preview without a valid catalog: ' + label, async ({ host, page }) => {
    const updateScope = scope({ include: [old, unsupported], mode: 'all' });
    const valid = preview(catalog, [missing(old, 'include')]);
    host.reply('/scope/preview', invalid(valid));
    await host.mount({ config: config({ updateScope }), preview: valid });
    await expect(tx(page, /更新范围预览失败：预览返回数据格式异常/)).toBeVisible();
    await expect(summary(page, 6, 0)).toHaveCount(0);
    await manage(page).click();
    const dialog = modal(page);
    for (const action of [all, none, '确定']) await expect(button(dialog, action)).toBeDisabled();
    await expect(dialog.getByRole('checkbox')).toHaveCount(0);
    await button(dialog, '重试').click();
    await expect(button(dialog, '确定')).toBeEnabled();
    await expect(button(dialog, all)).toBeEnabled();
    await expect(dialog.getByRole('checkbox')).toHaveCount(6);
    await expect(tx(dialog, unsupported)).toBeVisible();
    await expect(tx(dialog, old)).toBeVisible();
    const candidate = check(dialog, pkg('a'));
    await candidate.check();
    await button(dialog, none).click();
    await expect(candidate).not.toBeChecked();
    await button(dialog, '确定').click();
    await dirty(page, false);
    expect(previews(host)).toBe(2);
  });
}

test('A09 valid dialog snapshot keeps search, order and edits across refresh failure', async ({ host, page }) => {
  const updateScope = scope({ mode: 'enabled', include: [old, unsupported] });
  const valid = preview(matrixResponse(matrix[1]).plugins, [missing(old, 'include')]);
  await host.mount({ config: config({ updateScope }), preview: valid });
  await settledPreview(page, 3, 3);
  const release = host.hold('/scope/preview');
  await refresh(page).click();
  await expect.poll(() => previews(host)).toBe(2);
  await manage(page).click();
  const dialog = modal(page);
  const order = await dialog.getByRole('checkbox').evaluateAll(items => items.map(item => item.getAttribute('aria-label')));
  expect(order).toHaveLength(6);
  await check(dialog, pkg('c')).check();
  await search(dialog).fill('PLUGIN-C');
  await expect(dialog.getByRole('checkbox')).toHaveCount(1);
  release(invalidPreviews[0][1](valid));
  await expect(tx(page, /更新范围预览失败：预览返回数据格式异常/)).toBeVisible();
  await expect(search(dialog)).toHaveValue('PLUGIN-C');
  await expect(dialog.getByRole('checkbox')).toHaveCount(1);
  await expect(check(dialog, pkg('c'))).toBeChecked();
  await button(dialog, '清空搜索').click();
  expect(await dialog.getByRole('checkbox').evaluateAll(items => items.map(item => item.getAttribute('aria-label')))).toEqual(order);
  await button(dialog, '确定').click();
  await expect.poll(() => previews(host)).toBe(3);
  expect(current(host, '/scope/preview').body.updateScope.include).toEqual([old, unsupported, pkg('c')]);
  await dirty(page);
});

const failedSaves = [
  ['HTTP failure', httpError(400, '合成保存拒绝'), /保存失败：合成保存拒绝/],
  ['business error', { json: { ok: false, error: '合成业务拒绝' } }, /保存失败：合成业务拒绝/],
  ['unconfirmed status', { json: {} }, /无法确认保存结果/],
  ...[
    ['invalid name', ['bad name'], []],
    ['ordinary intersection', ['duplicate'], ['duplicate']],
    ['scoped intersection', ['@one/shared'], ['@one/shared']],
  ].map(([name, include, exclude]) => [name, {
    json: { ok: true, config: config({ updateScope: scope({ include, exclude }) }) },
  }, /无法确认保存结果/]),
];

for (const [name, response, error] of failedSaves) {
  test('A09 failed save preserves draft and baseline without refreshing: ' + name, async ({ host, page }) => {
    const updateScope = scope({ include: ['@one/shared'], exclude: ['@two/shared'] });
    await host.mount({ config: config({ updateScope }) });
    await settledPreview(page);
    const auto = switchFor(page, '启用自动检查');
    await auto.click();
    const trigger = button(page, '立即检查');
    host.next('/config', response);
    await trigger.click();
    await button(confirmation(page), '保存并检查').click();
    await expect(tx(page, error)).toBeVisible();
    await expect(trigger).toBeFocused();
    await dirty(page);
    await expect(auto).not.toBeChecked();
    expect(runCounts(host)).toEqual([1, 0]);
    expect(previews(host)).toBe(1);
    await auto.click();
    await dirty(page, false);
    await auto.click();
    await button(page, '保存').click();
    await dirty(page, false);
    await expect.poll(() => previews(host)).toBe(2);
    expect(runCounts(host)).toEqual([2, 0]);
    expect(current(host, '/config').body.updateScope).toEqual(updateScope);
  });
}

test('A09 rejects invalid run counts and distinguishes zero, omissions and error priorities', async ({ host, page }) => {
  test.setTimeout(60_000);
  await host.mount({ config: config({ autoApply: false }) });
  await settledPreview(page);
  const trigger = button(page, '立即检查');
  for (const field of ['checked', 'updatable', 'eligible', 'excluded']) {
    for (const value of [-1, 0.5, '1']) {
      const result = { checked: 0, updatable: 0, scope: { eligible: 0, excluded: 6 } };
      const object = field === 'checked' || field === 'updatable' ? result : result.scope;
      object[field] = value;
      host.reply('/run', { ok: true, result });
      await trigger.click();
      await expect(tx(page, '检查失败：检查结果统计数据异常')).toBeVisible();
      await expect(tx(page, /检查 \d+ 个，更新|已是最新|没有需要检查/)).toHaveCount(0);
      await expect(trigger).toBeEnabled();
    }
  }
  for (const [payload, note] of [
    [{ ok: true, result: { checked: 0 } }, '检查 0 个，更新 0 个，失败 0 个'],
    [runResult({ updatable: 2 }), '检查 6 个，发现 2 个可更新（只检查，不安装）'],
    [runResult({ checked: 0, scope: { eligible: 0, excluded: 0 }, note: '范围为空' }), '范围为空'],
    [{ ok: false, error: '错误优先', skipped: '跳过', result: { note: '附注' } }, '检查失败：错误优先'],
    [{ ok: false, skipped: '跳过优先', result: { note: '附注' } }, '已跳过：跳过优先'],
    [{ ok: false, result: { note: '后备附注' } }, '检查失败：后备附注'],
    [{ ok: true, skipped: '无需重复运行' }, '已跳过：无需重复运行'],
  ]) {
    host.reply('/run', payload);
    await trigger.click();
    await expect(tx(page, note)).toBeVisible();
    await expect(trigger).toBeEnabled();
  }
  expect(runCounts(host)).toEqual([0, 19]);
});

for (const [outcome, mode, timingInput, response, note] of [
  ['success', 'daily', 'input[type="time"]', runResult(), /已保存；检查 6 个/],
  ['failure', 'interval', 'input[type="number"][max="48"]', { ok: false, error: '合成检查失败' }, /设置已保存，但检查失败：合成检查失败/],
  ['invalid statistics', 'daily', 'input[type="time"]', runResult({ checked: -1 }), '设置已保存，但检查失败：检查结果统计数据异常'],
]) {
  test('A10 holds config/run, prevents duplicates and restores focus after ' + outcome, async ({ host, page }) => {
    const initial = config({ mode, updateScope: scope({ mode: 'enabled' }) });
    await host.mount({ config: initial, preview: matrixResponse(matrix[1]) });
    await settledPreview(page, 3, 3);
    const auto = switchFor(page, '启用自动检查');
    const trigger = button(page, '立即检查');
    const save = button(page, '保存');
    const settings = [
      auto, switchFor(page, '发现更新就自动安装'), switchFor(page, '开机弹窗汇报结果'), cooldown(page),
      manage(page), manage(page, '黑名单'), switchFor(page, /^白名单开关$/), switchFor(page, /^黑名单开关$/),
      scopeMode(page), page.getByRole('combobox').filter({ has: page.locator('option[value="startup"]') }),
      page.locator(timingInput),
    ];
    for (const control of settings) await expect(control).toBeEnabled();
    await auto.click();
    await trigger.click();
    const dialog = confirmation(page);
    const focusCount = await trackFocus(page, trigger);
    // Exercise the registered handlers even if an event reaches controls behind the modal.
    for (const control of [trigger, save, manage(page)]) await control.evaluate(element => element.click());
    await expect(page.getByRole('dialog')).toHaveCount(1);
    expect(runCounts(host)).toEqual([0, 0]);
    const releaseSave = host.hold('/config');
    const releaseRun = host.hold('/run');
    const confirm = button(dialog, '保存并检查');
    if (outcome === 'success') {
      await confirm.focus();
      await page.keyboard.press('Enter');
    } else {
      await confirm.dblclick();
    }
    await expect.poll(() => runCounts(host)).toEqual([1, 0]);
    await expect(dialog).toHaveCount(0);
    for (const control of [trigger, save, ...settings]) {
      await expect(control).toBeDisabled();
    }
    expect(await focusCount()).toBe(0);
    await dirty(page);
    for (const control of [trigger, save, manage(page)]) await control.evaluate(element => element.click());
    expect(runCounts(host)).toEqual([1, 0]);
    expect(current(host, '/config').body).toEqual({ ...initial, enabled: false });
    releaseSave({ ok: true, config: { ...initial, enabled: false, cooldownHours: 2 } });
    await expect.poll(() => runCounts(host)).toEqual([1, 1]);
    await dirty(page, false);
    await expect(cooldown(page)).toHaveValue('2');
    for (const control of [trigger, save, ...settings]) {
      await expect(control).toBeDisabled();
    }
    expect(await focusCount()).toBe(0);
    expect(previews(host)).toBe(1);
    host.next('/status', httpError(500, '合成状态刷新失败'));
    host.next('/log', { abort: 'failed' });
    releaseRun(response);
    await expect(trigger).toBeFocused();
    expect(await focusCount()).toBe(1);
    await expect(tx(page, note)).toBeVisible();
    await expect(tx(page, /合成状态刷新失败|Failed to fetch/)).toHaveCount(0);
    await expect.poll(() => previews(host)).toBe(2);
    await dirty(page, false);
    for (const control of [trigger, save, ...settings]) await expect(control).toBeEnabled();
    await expect(auto).not.toBeChecked();
    await expect(cooldown(page)).toHaveValue('2');
    await button(page, '刷新').click();
    await expect.poll(() => host.records('/log').length).toBe(3);
    expect(await focusCount()).toBe(1);
    expect(runCounts(host)).toEqual([1, 1]);
    expect(host.requests.map(record => record.path).slice(3, 8)).toEqual(['/config', '/run', '/status', '/log', '/scope/preview']);
    if (outcome === 'invalid statistics') {
      await expect(tx(page, /检查 \d+ 个，更新|已是最新|没有需要检查/)).toHaveCount(0);
      await cooldown(page).fill('3');
      await dirty(page);
      await cooldown(page).fill('2');
      await dirty(page, false);
      expect(runCounts(host)).toEqual([1, 1]);
      expect(await focusCount()).toBe(1);
    }
  });
}

async function viewportControls(page, controls) {
  for (const control of controls) {
    await expect(control).toBeInViewport({ ratio: 1 });
    expect(await control.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return element.contains(hit);
    })).toBe(true);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

async function contrast(locator, surfaceLocator) {
  const background = await surfaceLocator.evaluate(node => getComputedStyle(node).backgroundColor);
  const foreground = await locator.evaluate(node => getComputedStyle(node).color);
  const luminance = color => {
    const components = color.match(/\d+(?:\.\d+)?/g).slice(0, 3).map(value => Number(value) / 255);
    const [r, g, b] = components.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [lighter, darker] = [luminance(background), luminance(foreground)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

const layoutCases = [
  [1440, 900, false, 6, 1], [1440, 900, true, 6, 1],
  [1280, 720, false, 50, 1], [1280, 720, true, 1, 1],
  [800, 700, false, 0, 1], [800, 700, true, 6, 1],
  [480, 640, false, 200, 1],
  [1440, 900, false, 50, 1.25], [1440, 900, true, 50, 1.5],
];

for (const [width, height, light, size, zoom] of layoutCases) {
  test('A11 layout ' + [width, height, light ? 'light' : 'dark', size, zoom].join(' / '), async ({ host, page }) => {
    const name = '@fixture/' + 'long-plugin-name-'.repeat(12) + 'tail';
    const batch = largeCatalog(size);
    if (size > 1) batch[0] = { ...batch[0], name };
    const conflict = size === 0 ? [] : [batch[0].name];
    // Desktop zoom reduces the CSS layout viewport, including vw and vh units.
    // Headless has no browser toolbar, so exercise the equivalent layout geometry.
    const viewport = { width: Math.floor(width / zoom), height: Math.floor(height / zoom) };
    await page.setViewportSize(viewport);
    await host.mount({
      config: config({ updateScope: scope({ exclude: conflict }) }),
      preview: preview(batch), light,
    });
    if (size === 0) await expect(tx(page, '当前没有支持更新的已安装插件。')).toBeVisible();
    else await settledPreview(page, size, 0);
    expect(await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual(viewport);
    if (width === 1440 && light && zoom === 1) await screenshot(page, 'S02-settings-light', true);
    const save = button(page, '保存');
    await save.scrollIntoViewIfNeeded();
    await viewportControls(page, [save, button(page, '立即检查')]);
    await manage(page).click();
    const dialog = modal(page);
    await expect(dialog.getByRole('checkbox')).toHaveCount(size);
    await viewportControls(page, [search(dialog), button(dialog, '取消'), button(dialog, '确定')]);
    expect(await contrast(tx(dialog, '管理白名单'), dialog)).toBeGreaterThanOrEqual(4.5);
    if (size > 0) {
      const first = check(dialog, batch[0].name);
      await expect(first).toBeDisabled();
      await expect(tx(dialog, '已在黑名单')).toBeVisible();
      const badge = tx(dialog, '已在黑名单');
      expect(await contrast(badge, badge)).toBeGreaterThanOrEqual(4.5);
    }
    if (size > 1) {
      const longName = tx(dialog, name);
      await expect(longName).toBeVisible();
      expect(await longName.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getClientRects().length;
      })).toBeGreaterThan(1);
      expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      const last = check(dialog, batch.at(-1).name);
      await last.evaluate(node => node.scrollIntoView({ block: 'center' }));
      await expect(last).toBeInViewport({ ratio: 0.9 });
      await expect(last).not.toBeChecked();
      await last.check();
      await expect(last).toBeChecked();
      await last.uncheck();
      await viewportControls(page, [search(dialog), button(dialog, '确定')]);
    }
    if (width === 480) {
      await search(dialog).fill('@FIXTURE/LONG');
      await expect(check(dialog, name)).toBeInViewport();
      await button(dialog, '清空搜索').click();
      await check(dialog, name).evaluate(node => node.scrollIntoView({ block: 'center' }));
      await expect(check(dialog, name)).toBeInViewport();
      await screenshot(page, 'S07-narrow-long-list');
    }
    await button(dialog, '取消').click();
    await expect(manage(page)).toBeFocused();
    await dirty(page, false);
    expect(previews(host)).toBe(1);
  });
}

const popupResult = {
  checked: 6,
  applied: [{ name: pkg('a'), from: '1.0.0', to: '2.0.0' }],
  failed: [
    { name: pkg('b'), inUse: false, reason: '合成安装错误' },
    { name: pkg('c'), inUse: true, reason: '合成占用' },
  ],
  deferred: [{ name: pkg('d') }],
};
const popup = { show: true, day: '2026-05-12', at: '2026-05-12T08:30:00.000Z', result: popupResult };
const repairButton = '关闭插件并更新，然后重启 DSH';

for (const end of ['success', 'failure', 'conflict']) {
  test('A12 startup popup repair ' + end, async ({ host, page }) => {
    await page.clock.install();
    host.reply('/status', status(config(), { popup }));
    await host.mount({ slot: 'shell.overlay' });
    const dialog = page.getByRole('dialog');
    await expect(tx(dialog, /检查了 6 个插件，1 个已更新/)).toBeVisible();
    await expect(tx(dialog, /1.0.0 → 2.0.0/)).toBeVisible();
    await expect(tx(dialog, /合成安装错误/)).toBeVisible();
    await expect(tx(dialog, /插件正在使用中 —— 合成占用/)).toBeVisible();
    await expect(tx(dialog, /延后重试：@fixture\/plugin-d/)).toBeVisible();
    if (end === 'success') await screenshot(page, 'S08-update-popup');
    const release = end === 'conflict' ? null : host.hold('/fix');
    if (!release) host.next('/fix', httpError(409, '上一轮检查还没跑完'));
    const action = button(dialog, repairButton);
    await action.click();
    await expect(tx(dialog, '处理中…')).toBeVisible();
    await expect(button(dialog, '稍后')).toBeDisabled();
    await expect(action).toHaveCount(0);
    expect(host.records('/fix').map(record => record.body)).toEqual([{}]);
    if (end !== 'conflict') {
      const steps = [{ step: 'disable', name: pkg('c'), ok: true }];
      host.reply('/status', status(config(), { popup, fix: { running: true, done: false, steps } }));
      const firstPoll = page.waitForResponse(response => response.url().endsWith('/status'));
      const accepted = page.waitForResponse(response => response.url().endsWith('/fix'));
      release({ ok: true, started: true });
      await (await accepted).finished();
      // Wait for the fix response to be consumed before advancing the polling clock.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.clock.runFor(1500);
      await firstPoll;
      await expect(tx(dialog, pkg('c') + '：已关闭')).toBeVisible();
      const fix = end === 'success'
        ? { done: true, running: false, steps: [...steps, { step: 'update', applied: [{}], failed: [] }, { step: 'restart', ok: true }] }
        : { done: true, running: false, error: '合成修复失败', steps };
      host.reply('/status', status(config(), { popup, fix }));
      await page.clock.runFor(1500);
      if (end === 'success') {
        await expect(tx(dialog, '重新更新：装上 1 个，失败 0 个')).toBeVisible();
        await expect(tx(dialog, '已安排重启 DeepSeek Harness')).toBeVisible();
      } else {
        await expect(tx(dialog, '合成修复失败')).toBeVisible();
      }
      await expect(button(dialog, '稍后')).toBeEnabled();
      expect(host.records('/status')).toHaveLength(3);
    } else {
      await expect(tx(dialog, '上一轮检查还没跑完')).toBeVisible();
    }
    await button(dialog, end === 'conflict' ? '×' : '稍后').click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => host.records('/popup/ack').length).toBe(1);
    expect(current(host, '/popup/ack').body).toEqual({});
    expect(host.records('/fix')).toHaveLength(1);
  });
}

test('A12 normal failure does not expose repair, close acknowledges once', async ({ host, page }) => {
  host.reply('/status', status(config(), { popup: { ...popup, result: { checked: 1, failed: popupResult.failed.slice(0, 1) } } }));
  await host.mount({ slot: 'shell.overlay' });
  const dialog = page.getByRole('dialog');
  await expect(tx(dialog, /合成安装错误/)).toBeVisible();
  await expect(button(dialog, repairButton)).toHaveCount(0);
  await button(dialog, '×').click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => host.records('/popup/ack').length).toBe(1);
  expect(host.records('/fix')).toHaveLength(0);
});
