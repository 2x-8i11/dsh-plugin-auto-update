import { createHash } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

export const FIXTURE_SCOPE = '@dsh-ci-fixture';

export const FIXTURE_PACKAGES = [
  {
    name: '@dsh-ci-fixture/plugin-a',
    shortId: 'plugin-a',
    title: 'Fixture Plugin A',
    initialEnabled: true,
    installedVersion: '1.0.0',
    updateVersion: '1.1.0',
  },
  {
    name: '@dsh-ci-fixture/plugin-b',
    shortId: 'plugin-b',
    title: 'Fixture Plugin B',
    initialEnabled: true,
    installedVersion: '1.0.0',
    updateVersion: '1.1.0',
  },
  {
    name: '@dsh-ci-fixture/plugin-c',
    shortId: 'plugin-c',
    title: 'Fixture Plugin C',
    initialEnabled: true,
    installedVersion: '1.0.0',
    updateVersion: '1.1.0',
  },
  {
    name: '@dsh-ci-fixture/plugin-d',
    shortId: 'plugin-d',
    title: 'Fixture Plugin D',
    initialEnabled: false,
    installedVersion: '1.0.0',
    updateVersion: '1.1.0',
  },
  {
    name: '@dsh-ci-fixture/plugin-e',
    shortId: 'plugin-e',
    title: 'Fixture Plugin E',
    initialEnabled: false,
    installedVersion: '1.0.0',
    updateVersion: '1.1.0',
  },
  {
    name: '@dsh-ci-fixture/plugin-f',
    shortId: 'plugin-f',
    title: 'Fixture Plugin F',
    initialEnabled: false,
    installedVersion: '1.0.0',
    updateVersion: '1.1.0',
  },
];

export const INITIAL_ALLOWLIST_CONFIG = {
  mode: 'startup',
  dailyAt: '09:30',
  intervalHours: 6,
  popupEnabled: false,
  enabled: false,
  autoApply: false,
  cooldownHours: null,
  updateScope: {
    mode: 'allowlist',
    includeEnabled: false,
    excludeEnabled: false,
    include: ['@dsh-ci-fixture/plugin-c', '@dsh-ci-fixture/plugin-e'],
    exclude: ['@dsh-ci-fixture/plugin-b', '@dsh-ci-fixture/plugin-f'],
  },
};

export function assertHostedCiRunner(workDir) {
  if (process.env.GITHUB_ACTIONS !== 'true') {
    throw new Error('Refusing host execution: GITHUB_ACTIONS must be "true".');
  }
  if (process.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
    throw new Error('Refusing host execution: RUNNER_ENVIRONMENT must be "github-hosted".');
  }
  if (process.env.RUNNER_OS !== 'Linux') {
    throw new Error('Refusing host execution: RUNNER_OS must be "Linux".');
  }
  if (process.env.UI4B_ALLOW_HOST_EXEC !== '1' && process.env.UI4C_ALLOW_HOST_EXEC !== '1') {
    throw new Error('Refusing host execution: UI4B_ALLOW_HOST_EXEC or UI4C_ALLOW_HOST_EXEC must be "1".');
  }
  const runnerTemp = process.env.RUNNER_TEMP;
  if (!runnerTemp || !path.isAbsolute(runnerTemp)) {
    throw new Error('Refusing host execution: RUNNER_TEMP must be an absolute path.');
  }
  if (!workDir || !path.isAbsolute(workDir)) {
    throw new Error('Refusing host execution: workDir must be an absolute path.');
  }
  const resolvedTemp = path.resolve(runnerTemp);
  const resolvedWork = path.resolve(workDir);
  const rel = path.relative(resolvedTemp, resolvedWork);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('Refusing host execution: workDir must reside strictly inside RUNNER_TEMP.');
  }
}

function writeTarString(buf, offset, length, value) {
  const bytes = Buffer.from(value, 'utf8');
  bytes.copy(buf, offset, 0, Math.min(bytes.length, length));
}

function writeTarOctal(buf, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, '0') + '\0';
  buf.write(text, offset, length, 'ascii');
}

function createTarHeader(filePath, byteLength, mode = 0o644) {
  const header = Buffer.alloc(512, 0);
  writeTarString(header, 0, 100, filePath);
  writeTarOctal(header, 100, 8, mode);
  writeTarOctal(header, 108, 8, 0);
  writeTarOctal(header, 116, 8, 0);
  writeTarOctal(header, 124, 12, byteLength);
  writeTarOctal(header, 136, 12, 1735689600);
  header.fill(0x20, 148, 156);
  header.write('0', 156, 1, 'ascii');
  writeTarString(header, 257, 6, 'ustar\0');
  writeTarString(header, 263, 2, '00');
  writeTarString(header, 265, 32, 'ci');
  writeTarString(header, 297, 32, 'ci');
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i];
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function createTgz(entries) {
  const chunks = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content, 'utf8');
    chunks.push(createTarHeader(entry.path, data.length, entry.mode ?? 0o644));
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

function buildVersionManifest(pkg, version) {
  return {
    name: pkg.name,
    version,
    type: 'module',
    description: `Zero-side-effect CI fixture bundle (${pkg.title})`,
    main: './index.js',
    exports: { '.': './index.js' },
    files: ['index.js', 'cordis.patch.yml'],
    engines: { node: '>=20' },
    dsh: {
      title: pkg.title,
      bundle: {
        patch: './cordis.patch.yml',
      },
      engines: {
        dsh: '>=0.2.2-rc.1',
      },
    },
  };
}

export function buildFixtureTarball(pkg, version = pkg.installedVersion) {
  const manifest = buildVersionManifest(pkg, version);
  const patchYaml = [
    '- insert:',
    `    - id: dsh-ci-fixture-${pkg.shortId}`,
    `      name: '${pkg.name}'`,
    '      config: {}',
    '',
  ].join('\n');
  const indexJs = [
    `export const name = 'dsh-ci-fixture-${pkg.shortId}';`,
    'export function apply() {}',
    '',
  ].join('\n');
  const tgz = createTgz([
    { path: 'package/package.json', content: `${JSON.stringify(manifest, null, 2)}\n` },
    { path: 'package/cordis.patch.yml', content: patchYaml },
    { path: 'package/index.js', content: indexJs },
  ]);
  const shasum = createHash('sha1').update(tgz).digest('hex');
  const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
  return { tgz, shasum, integrity, manifest };
}

function buildPackument(pkg, baseUrl, tarball100, tarball110) {
  const time100 = '2025-01-01T00:00:00.000Z';
  const time110 = '2025-06-01T00:00:00.000Z';
  return {
    name: pkg.name,
    description: `Zero-side-effect CI fixture bundle (${pkg.title})`,
    'dist-tags': {
      latest: pkg.updateVersion,
    },
    time: {
      created: time100,
      modified: time110,
      [pkg.installedVersion]: time100,
      [pkg.updateVersion]: time110,
    },
    versions: {
      [pkg.installedVersion]: {
        ...tarball100.manifest,
        dist: {
          shasum: tarball100.shasum,
          integrity: tarball100.integrity,
          tarball: `${baseUrl}/tarballs/${pkg.shortId}-${pkg.installedVersion}.tgz`,
        },
      },
      [pkg.updateVersion]: {
        ...tarball110.manifest,
        dist: {
          shasum: tarball110.shasum,
          integrity: tarball110.integrity,
          tarball: `${baseUrl}/tarballs/${pkg.shortId}-${pkg.updateVersion}.tgz`,
        },
      },
    },
  };
}

function sendJson(res, status, body, method = 'GET') {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(method === 'HEAD' ? undefined : payload);
}

function sanitizeUserAgent(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw
    .replace(/https?:\/\/\S+/gi, '[url-omitted]')
    .replace(/\b((?:token|code|auth|secret)=)[^&\s"'<>]+/gi, '$1[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function decodePackagePath(pathname) {
  if (!pathname || pathname === '/') return null;
  const trimmed = pathname.replace(/^\/+/, '');
  if (!trimmed || trimmed.startsWith('tarballs/')) return null;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

export async function createFixtureRegistry({
  workDir,
  host = '127.0.0.1',
  port = 0,
  phase = 'quiet',
  allowTarball100 = false,
  allowedTarball100Packages = null,
  allowTarball110 = false,
  allowedTarball110Packages = null,
} = {}) {
  assertHostedCiRunner(workDir);
  if (host !== '127.0.0.1') {
    throw new Error('Fixture registry must bind strictly to 127.0.0.1.');
  }

  let currentPhase = phase;
  let currentAllowTarball100 = Boolean(allowTarball100);
  let currentAllowedTarball100Packages = allowedTarball100Packages ? new Set(allowedTarball100Packages) : null;
  let currentAllowTarball110 = Boolean(allowTarball110);
  let currentAllowedTarball110Packages = allowedTarball110Packages ? new Set(allowedTarball110Packages) : null;
  let recordSeq = 0;
  const records = [];
  const pkgByName = new Map();
  const pkgByShortId = new Map();
  const tarballs100 = new Map();
  const tarballs110 = new Map();

  for (const pkg of FIXTURE_PACKAGES) {
    pkgByName.set(pkg.name, pkg);
    pkgByShortId.set(pkg.shortId, pkg);
    tarballs100.set(pkg.shortId, buildFixtureTarball(pkg, pkg.installedVersion));
    tarballs110.set(pkg.shortId, buildFixtureTarball(pkg, pkg.updateVersion));
  }

  let baseUrl = '';

  const server = http.createServer((req, res) => {
    const method = req.method || 'GET';
    const parsedUrl = new URL(req.url || '/', baseUrl || 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const at = new Date().toISOString();
    const userAgent = sanitizeUserAgent(req.headers['user-agent']);

    if (method !== 'GET' && method !== 'HEAD') {
      records.push({ seq: ++recordSeq, at, phase: currentPhase, kind: 'method-violation', method, pathname, userAgent, violation: 'read-only-method' });
      sendJson(res, 405, { error: 'Read-only fixture registry' }, method);
      return;
    }

    if (pathname.startsWith('/tarballs/') || pathname.endsWith('.tgz')) {
      const tarballMatch = /^\/tarballs\/([a-z0-9-]+)-(\d+\.\d+\.\d+)\.tgz$/.exec(pathname);
      if (!tarballMatch) {
        records.push({
          seq: ++recordSeq,
          at,
          phase: currentPhase,
          kind: 'tarball-download',
          method,
          pathname,
          packageName: null,
          version: null,
          userAgent,
          violation: 'tarball-unexpected-path',
        });
        sendJson(res, 403, { error: 'Unexpected tarball path' }, method);
        return;
      }
      const [, shortId, version] = tarballMatch;
      const pkg = pkgByShortId.get(shortId);
      if (!pkg) {
        records.push({
          seq: ++recordSeq,
          at,
          phase: currentPhase,
          kind: 'tarball-download',
          method,
          pathname,
          packageName: null,
          version,
          userAgent,
          violation: 'tarball-unknown-package',
        });
        sendJson(res, 403, { error: 'Unknown tarball package' }, method);
        return;
      }
      if (version === pkg.updateVersion) {
        if (!currentAllowTarball110) {
          records.push({
            seq: ++recordSeq,
            at,
            phase: currentPhase,
            kind: 'tarball-download',
            method,
            pathname,
            packageName: pkg.name,
            version,
            userAgent,
            violation: 'tarball-1.1.0-forbidden',
          });
          sendJson(res, 403, { error: 'Downloading fixture version 1.1.0 is forbidden' }, method);
          return;
        }
        if (currentAllowedTarball110Packages && !currentAllowedTarball110Packages.has(pkg.name)) {
          records.push({
            seq: ++recordSeq,
            at,
            phase: currentPhase,
            kind: 'tarball-download',
            method,
            pathname,
            packageName: pkg.name,
            version,
            userAgent,
            violation: 'tarball-1.1.0-unexpected-package',
          });
          sendJson(res, 403, { error: `Downloading fixture ${pkg.name}@${version} is forbidden in phase ${currentPhase}` }, method);
          return;
        }
        const tgz = tarballs110.get(shortId).tgz;
        records.push({
          seq: ++recordSeq,
          at,
          phase: currentPhase,
          kind: 'tarball-download',
          method,
          pathname,
          packageName: pkg.name,
          version,
          userAgent,
        });
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': tgz.length,
          'cache-control': 'no-store',
        });
        res.end(method === 'HEAD' ? undefined : tgz);
        return;
      }
      if (version === pkg.installedVersion) {
        if (!currentAllowTarball100) {
          records.push({
            seq: ++recordSeq,
            at,
            phase: currentPhase,
            kind: 'tarball-download',
            method,
            pathname,
            packageName: pkg.name,
            version,
            userAgent,
            violation: 'tarball-1.0.0-forbidden-in-phase',
          });
          sendJson(res, 403, { error: `Downloading fixture ${version} is forbidden in phase ${currentPhase}` }, method);
          return;
        }
        if (currentAllowedTarball100Packages && !currentAllowedTarball100Packages.has(pkg.name)) {
          records.push({
            seq: ++recordSeq,
            at,
            phase: currentPhase,
            kind: 'tarball-download',
            method,
            pathname,
            packageName: pkg.name,
            version,
            userAgent,
            violation: 'tarball-1.0.0-unexpected-package',
          });
          sendJson(res, 403, { error: `Downloading fixture ${pkg.name}@${version} is forbidden in phase ${currentPhase}` }, method);
          return;
        }
        const tgz = tarballs100.get(shortId).tgz;
        records.push({
          seq: ++recordSeq,
          at,
          phase: currentPhase,
          kind: 'tarball-download',
          method,
          pathname,
          packageName: pkg.name,
          version,
          userAgent,
        });
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': tgz.length,
          'cache-control': 'no-store',
        });
        res.end(method === 'HEAD' ? undefined : tgz);
        return;
      }
      records.push({
        seq: ++recordSeq,
        at,
        phase: currentPhase,
        kind: 'tarball-download',
        method,
        pathname,
        packageName: pkg.name,
        version,
        userAgent,
        violation: 'tarball-unknown-version',
      });
      sendJson(res, 403, { error: 'Unexpected tarball version' }, method);
      return;
    }

    const decodedPkg = decodePackagePath(pathname);
    if (decodedPkg && pkgByName.has(decodedPkg)) {
      const pkg = pkgByName.get(decodedPkg);
      records.push({ seq: ++recordSeq, at, phase: currentPhase, kind: 'packument', method, pathname, packageName: pkg.name, userAgent });
      sendJson(res, 200, buildPackument(pkg, baseUrl, tarballs100.get(pkg.shortId), tarballs110.get(pkg.shortId)), method);
      return;
    }

    records.push({
      seq: ++recordSeq,
      at,
      phase: currentPhase,
      kind: 'other-package',
      method,
      pathname,
      packageName: decodedPkg || pathname,
      userAgent,
      ...(currentPhase !== 'prepare' ? { violation: 'unexpected-package-query' } : {}),
    });
    sendJson(res, 404, { error: 'Not found in fixture registry' }, method);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  baseUrl = `http://127.0.0.1:${actualPort}`;

  const filterByPhase = (targetPhase) =>
    targetPhase === undefined ? records : records.filter((item) => item.phase === targetPhase);

  return {
    port: actualPort,
    url: baseUrl,
    setPhase(nextPhase, options = {}) {
      currentPhase = nextPhase;
      if (typeof options.allowTarball100 === 'boolean') {
        currentAllowTarball100 = options.allowTarball100;
      }
      if (options.allowedTarball100Packages !== undefined) {
        currentAllowedTarball100Packages = options.allowedTarball100Packages
          ? new Set(options.allowedTarball100Packages)
          : null;
      } else if (options.allowTarball100 === false) {
        currentAllowedTarball100Packages = null;
      }
      if (typeof options.allowTarball110 === 'boolean') {
        currentAllowTarball110 = options.allowTarball110;
      }
      if (options.allowedTarball110Packages !== undefined) {
        currentAllowedTarball110Packages = options.allowedTarball110Packages
          ? new Set(options.allowedTarball110Packages)
          : null;
      } else if (options.allowTarball110 === false) {
        currentAllowedTarball110Packages = null;
      }
    },
    getRecords(targetPhase) {
      return filterByPhase(targetPhase).map((item) => ({ ...item }));
    },
    getQueriedPackages(targetPhase) {
      const names = new Set();
      for (const item of filterByPhase(targetPhase)) {
        if (item.kind === 'packument' || item.kind === 'other-package') {
          if (item.packageName) names.add(item.packageName);
        }
      }
      return [...names].sort();
    },
    getQueryCounts(targetPhase) {
      const counts = {};
      for (const item of filterByPhase(targetPhase)) {
        if (item.kind === 'packument' || item.kind === 'other-package') {
          const key = item.packageName || item.pathname;
          counts[key] = (counts[key] || 0) + 1;
        }
      }
      return counts;
    },
    getUnexpectedQueries(targetPhase) {
      return filterByPhase(targetPhase)
        .filter((item) => item.kind === 'other-package')
        .map((item) => ({ ...item }));
    },
    getTarballDownloads(targetPhase) {
      return filterByPhase(targetPhase)
        .filter((item) => item.kind === 'tarball-download')
        .map((item) => ({ ...item }));
    },
    getTarballDownloadsExcept(excludedPhases = []) {
      const excluded = new Set(excludedPhases);
      return records
        .filter((item) => item.kind === 'tarball-download' && !excluded.has(item.phase))
        .map((item) => ({ ...item }));
    },
    getViolations(targetPhase) {
      return filterByPhase(targetPhase)
        .filter((item) => Boolean(item.violation))
        .map((item) => ({ ...item }));
    },
    getRedactedTimeline(targetPhase) {
      return filterByPhase(targetPhase).map((item) => ({
        seq: item.seq,
        at: item.at,
        phase: item.phase,
        kind: item.kind,
        method: item.method,
        packageName: item.packageName ?? null,
        version: item.version ?? null,
        userAgent: item.userAgent ?? null,
        ...(item.violation ? { violation: item.violation } : {}),
      }));
    },
    async close({ timeoutMs = 5000 } = {}) {
      server.closeIdleConnections?.();
      let timer = null;
      await Promise.race([
        new Promise((resolve) => server.close(() => resolve())),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            server.closeAllConnections?.();
            resolve();
          }, timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
      if (timer) clearTimeout(timer);
    },
  };
}
