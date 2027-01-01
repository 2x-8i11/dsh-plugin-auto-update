import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const origin = 'http://ui-4a.invalid';
const prefix = '/dsh-auto-update';
const at = '2026-05-12T08:30:00.000Z';
const routes = new Map([
  ['/status', 'GET'], ['/log', 'GET'], ['/scope/preview', 'POST'],
  ['/config', 'POST'], ['/run', 'POST'], ['/popup/ack', 'POST'], ['/fix', 'POST'],
]);

const [client, react] = await Promise.all([
  readFile(new URL('../client.js', import.meta.url)),
  build({
    stdin: {
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      contents: [
        "import * as React from 'react';",
        "import { createRoot } from 'react-dom/client';",
        'const components = new Map();',
        'const injected = [];',
        'let registration;',
        'window.__ModuleLoader__ = { load(module) {',
        '  const plugin = module.factory(name => {',
        "    if (name !== 'react') throw new Error('Unexpected module: ' + name);",
        '    return React;',
        '  });',
        '  plugin.apply({ slots: {',
        '    inject(name, register) { injected.push(name); register(); },',
        '    register(meta, Component) { components.set(meta.name, { meta, Component }); },',
        "  }, get: () => ({ getLocale: () => ({ active: document.documentElement.lang }) }) });",
        '  registration = { id: module.id, dependencies: plugin.inject, injected };',
        '} };',
        'window.mountSlot = (name, strict) => {',
        '  const { Component, meta } = components.get(name);',
        "  const root = createRoot(document.querySelector('#host'));",
        '  const child = React.createElement(Component);',
        '  root.render(strict ? React.createElement(React.StrictMode, null, child) : child);',
        '  return { ...registration, slots: [...components.values()].map(({meta}) => ({',
        '    name: meta.name, id: meta.id, order: meta.order, label: meta.label?.(),',
        '  })) };',
        '};',
      ].join('\n'),
    },
    bundle: true,
    write: false,
    define: { 'process.env.NODE_ENV': '"development"' },
  }),
]);

const markup = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<link rel="icon" href="data:,">',
  '<style>',
  ':root { color-scheme: dark; --dsw-alias-bg-base:#10141c; --dsw-alias-bg-layer-1:#191f2a;',
  '  --dsw-alias-bg-layer-2:#232c3a; --dsw-alias-label-primary:#eef2f8;',
  '  --dsw-alias-label-secondary:#aab8ca; --dsw-alias-border-l1:#364153; --dsw-alias-border-l2:#5b6e89;',
  '  --dsw-alias-brand-primary:#81afff; --dsw-alias-state-success-primary:#61d080;',
  '  --dsw-alias-state-error-primary:#ff8989; --dsw-alias-state-warn-primary:#fac772; }',
  ':root.light { color-scheme: light; --dsw-alias-bg-base:#f0f3f9; --dsw-alias-bg-layer-1:#fff;',
  '  --dsw-alias-bg-layer-2:#fff; --dsw-alias-label-primary:#192436;',
  '  --dsw-alias-label-secondary:#47566a; --dsw-alias-border-l1:#c8d1e0; --dsw-alias-border-l2:#8395ad;',
  '  --dsw-alias-brand-primary:#254e9a; --dsw-alias-state-success-primary:#19743a;',
  '  --dsw-alias-state-error-primary:#a6262a; --dsw-alias-state-warn-primary:#805000; }',
  '* { box-sizing: border-box; }',
  'body { margin:0; padding:clamp(8px,2vw,24px); background:var(--dsw-alias-bg-base);',
  '  color:var(--dsw-alias-label-primary); font:14px system-ui,"Noto Sans CJK SC","Microsoft YaHei",sans-serif; }',
  '#host { max-width:1000px; margin:auto; }',
  '</style><script defer src="/react.js"></script><script defer src="/client.js"></script></head>',
  '<body><main id="host"></main></body></html>',
].join('\n');

export const scope = (overrides = {}) => ({
  mode: 'all', includeEnabled: false, excludeEnabled: false, include: [], exclude: [], ...overrides,
});

export const config = (overrides = {}) => ({
  mode: 'startup', dailyAt: '09:30', intervalHours: 6, enabled: true, popupEnabled: true,
  autoApply: true, cooldownHours: null, updateScope: scope(), ...overrides,
});

export const status = (settings, overrides = {}) => ({
  ok: true, running: false, today: at.slice(0, 10), config: settings,
  cooldown: { minutes: 360, hours: 6, configured: true, exists: true, path: '/fixture/pnpm-workspace.yaml', warning: null },
  popup: { show: false }, desktop: { exe: '/fixture/dsh.exe', isDesktop: true, mainPid: 100 }, last: null,
  state: { lastDay: at.slice(0, 10), lastCheckAt: at, skipUntil: null, pendingRefresh: [], attempts: null },
  ...overrides,
  fix: { running: false, startedAt: null, steps: [], done: false, error: null, ...overrides.fix },
});

export const preview = (plugins = [], uninstalled = []) => {
  const included = plugins.filter(plugin => plugin.included === true).length;
  return { ok: true, total: plugins.length, included, excluded: plugins.length - included, plugins, uninstalled };
};

export const pkg = letter => '@fixture/plugin-' + letter.toLowerCase();
export const plugin = (letter, overrides = {}) => ({
  name: pkg(letter), title: '测试插件 ' + letter, version: '1.2.3', enabled: 'ABC'.includes(letter),
  installed: true, included: true, reason: 'all', ...overrides,
});
export const catalog = Array.from('ABCDEF', letter => plugin(letter));
export const missing = (name, list) => ({ name, list, installed: false });
export const runResult = (overrides = {}) => ({
  ok: true, error: null, skipped: null, result: { checked: 6, updatable: 0, applied: [], failed: [], ...overrides },
});
export const httpError = (status, message) => ({ status, json: { ok: false, error: message } });

export async function browserHost(page, context) {
  const failures = [];
  const requests = [];
  const queued = new Map();
  const outstanding = new Set();
  const expectedNetworkErrors = new Map();
  const assets = new Map([
    ['/', { contentType: 'text/html; charset=utf-8', body: markup }],
    ['/react.js', { contentType: 'text/javascript; charset=utf-8', body: react.outputFiles[0].text }],
    ['/client.js', { contentType: 'text/javascript; charset=utf-8', body: client }],
  ]);
  let settings;
  let defaultPreview;
  let mounted = false;

  page.on('pageerror', error => failures.push(String(error)));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const url = message.location().url;
    const count = expectedNetworkErrors.get(url) ?? 0;
    if (count && /^Failed to load resource: /.test(message.text())) {
      expectedNetworkErrors.set(url, count - 1);
    } else {
      failures.push(message.text());
    }
  });
  context.on('page', other => {
    if (other !== page) failures.push('Unexpected additional page');
  });
  await context.routeWebSocket('**/*', socket => {
    failures.push('Unexpected WebSocket: ' + socket.url());
    return socket.close();
  });

  const defaults = {
    '/status': () => status(settings),
    '/log': () => ({ ok: true, entries: [{ at, level: 'info', event: 'fixture', message: '合成日志：检查完成' }] }),
    '/scope/preview': () => defaultPreview,
    '/config': body => ({ ok: true, config: structuredClone(body) }),
    '/run': () => runResult(),
    '/popup/ack': () => ({ ok: true }),
    '/fix': () => ({ ok: true, started: true }),
  };

  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.slice(prefix.length);
    const asset = assets.get(url.pathname);
    if (url.origin === origin && !url.search && asset && request.method() === 'GET') {
      await route.fulfill(asset);
      return;
    }
    if (url.origin !== origin || !url.pathname.startsWith(prefix + '/') ||
        routes.get(path) !== request.method() || (url.search && path !== '/log')) {
      failures.push('Unexpected request: ' + request.method() + ' ' + url.href);
      await route.abort('blockedbyclient');
      return;
    }

    const record = { path, query: url.search, body: request.postDataJSON() };
    requests.push(record);
    const replies = queued.get(path);
    const override = replies?.length ? await replies.shift() : undefined;
    const result = override ?? { json: defaults[path](record.body) };
    const responseStatus = result.status ?? 200;
    if (result.abort || responseStatus >= 400) {
      expectedNetworkErrors.set(url.href, (expectedNetworkErrors.get(url.href) ?? 0) + 1);
    }
    if (!result.abort && path === '/config' && result.json?.ok === true && result.json.config && responseStatus === 200) {
      settings = structuredClone(result.json.config);
    }
    if (result.abort) await route.abort(result.abort);
    else await route.fulfill({ status: responseStatus, json: result.json });
  });

  function next(path, response) {
    const replies = queued.get(path) ?? [];
    replies.push(response);
    queued.set(path, replies);
  }

  return {
    page, requests,
    records: path => requests.filter(record => record.path === path),
    reply: (path, json) => next(path, { json }),
    next,
    hold(path) {
      const { promise, resolve } = Promise.withResolvers();
      outstanding.add(resolve);
      next(path, promise);
      return (json, code = 200) => {
        outstanding.delete(resolve);
        resolve({ status: code, json });
      };
    },
    async mount(options = {}) {
      if (mounted) throw new Error('Each test mounts its own isolated page once');
      mounted = true;
      settings = structuredClone(options.config ?? config());
      defaultPreview = structuredClone(options.preview ?? preview(catalog));
      if (options.withoutAbortController) {
        await page.addInitScript(() => { window.AbortController = undefined; });
      }
      await page.goto(origin);
      return page.evaluate(({ slot, strict, light }) => {
        document.documentElement.classList.toggle('light', light);
        return window.mountSlot(slot, strict);
      }, {
        slot: options.slot ?? 'settings.section', strict: options.strict ?? false,
        light: options.light ?? false,
      });
    },
    finish() {
      for (const resolve of outstanding) resolve({ json: { ok: false, error: '测试结束' } });
      return failures;
    },
  };
}
