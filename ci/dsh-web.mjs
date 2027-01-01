import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  FIXTURE_PACKAGES,
  INITIAL_ALLOWLIST_CONFIG,
  assertHostedCiRunner,
  createFixtureRegistry,
} from './fixture-registry.mjs';

export { assertHostedCiRunner };

export const PINNED_DSH_VERSION = '0.4.0-rc.2';
export const MIN_NODE_VERSION = [24, 22, 3];
export const PRODUCT_PKG_NAME = '@aaayeaaa-p1ws/dsh-plugin-auto-update';

const SAFE_BASE_ENV_KEYS = ['PATH', 'USER', 'LANG', 'LC_ALL', 'TZ', 'TERM'];

export function assertNodeVersion(versionString = process.versions.node) {
  const parts = String(versionString).split('.').map((part) => Number.parseInt(part, 10));
  if (parts[0] !== 24) {
    throw new Error(`Expected Node 24.x (>= 24.22.3), got ${versionString}`);
  }
  for (let i = 0; i < 3; i += 1) {
    const actual = Number.isFinite(parts[i]) ? parts[i] : 0;
    if (actual > MIN_NODE_VERSION[i]) return versionString;
    if (actual < MIN_NODE_VERSION[i]) {
      throw new Error(`Node version ${versionString} is below required 24.22.3`);
    }
  }
  return versionString;
}

export function redactSecrets(input, extraSecrets = []) {
  let out = String(input ?? '');
  const sortedSecrets = [...extraSecrets]
    .filter((value) => typeof value === 'string' && value.length >= 6)
    .sort((a, b) => b.length - a.length);
  for (const secret of sortedSecrets) {
    out = out.split(secret).join('[redacted]');
  }
  return out
    .replace(/(https?:\/\/[^\s"'<>?#]+)([?#][^\s"'<>]+)/gi, '$1[redacted-query]')
    .replace(/([?&;#](?:token|code|auth|secret)=)[^&\s"'<>]+/gi, '$1[redacted]')
    .replace(/\b((?:token|code|auth|secret)=)[^&\s"'<>]+/gi, '$1[redacted]')
    .replace(/(dsh-auth-[^=;\s]+)(=[^;\s]*)?/gi, '$1=[redacted]')
    .replace(/(Bearer\s+)[^\s"'<>]+/gi, '$1[redacted]')
    .replace(/(Authorization:\s*)[^\r\n]+/gi, '$1[redacted]')
    .replace(/(Cookie:\s*)[^\r\n]+/gi, '$1[redacted]')
    .replace(/(Set-Cookie:\s*)[^\r\n]+/gi, '$1[redacted]');
}

export function buildIsolatedEnv({ workDir, registryUrl = null, baseEnv = process.env }) {
  const env = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    if (typeof baseEnv[key] === 'string' && baseEnv[key] !== '') {
      env[key] = baseEnv[key];
    }
  }
  const toolsBin = path.join(workDir, 'tools', 'node_modules', '.bin');
  const pnpmHome = path.join(workDir, 'pnpm-home');
  env.PATH = [toolsBin, pnpmHome, env.PATH || '/usr/local/bin:/usr/bin:/bin'].filter(Boolean).join(path.delimiter);
  env.HOME = path.join(workDir, 'home');
  env.DSH_HOME = path.join(workDir, 'dsh-home');
  env.DSH_PROFILE = 'web';
  env.DSH_PROFILE_DIR = path.join(workDir, 'dsh-home', 'profiles', 'web');
  env.XDG_CONFIG_HOME = path.join(workDir, 'xdg', 'config');
  env.XDG_CACHE_HOME = path.join(workDir, 'xdg', 'cache');
  env.XDG_DATA_HOME = path.join(workDir, 'xdg', 'data');
  env.XDG_STATE_HOME = path.join(workDir, 'xdg', 'state');
  env.TMPDIR = path.join(workDir, 'tmp');
  env.npm_config_cache = path.join(workDir, 'npm-cache');
  env.PNPM_HOME = pnpmHome;
  env.pnpm_config_store_dir = path.join(workDir, 'pnpm-store');
  env.pnpm_config_cache_dir = path.join(workDir, 'pnpm-cache');
  env.CI = 'true';
  env.NO_UPDATE_NOTIFIER = '1';
  if (registryUrl) {
    env.npm_config_registry = registryUrl;
    env.pnpm_config_registry = registryUrl;
  }
  return env;
}

async function writeIsolatedNpmrc({ workDir, registryUrl, scopedOnly }) {
  const lines = [];
  if (!scopedOnly) {
    lines.push(`registry=${registryUrl}`);
  }
  lines.push(`@dsh-ci-fixture:registry=${registryUrl}`);
  const content = `${lines.join('\n')}\n`;
  const homeDir = path.join(workDir, 'home');
  const profileDir = path.join(workDir, 'dsh-home', 'profiles', 'web');
  await mkdir(homeDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(homeDir, '.npmrc'), content, 'utf8');
  await writeFile(path.join(profileDir, '.npmrc'), content, 'utf8');
}

function runCommand(cmd, args, { cwd, env, timeoutMs = 180000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`Command timed out after ${timeoutMs}ms: ${cmd} ${args.join(' ')}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const outText = Buffer.concat(stdout).toString('utf8');
      const errText = Buffer.concat(stderr).toString('utf8');
      if (code !== 0) {
        reject(new Error(
          `Command failed (exit ${code}): ${cmd} ${args.join(' ')}\n` +
          `stdout: ${redactSecrets(outText).slice(-1500)}\n` +
          `stderr: ${redactSecrets(errText).slice(-1500)}`,
        ));
        return;
      }
      resolve({ stdout: outText, stderr: errText });
    });
  });
}

async function ensureDirs(workDir) {
  const dirs = [
    'tools',
    'packs',
    'home',
    'dsh-home',
    'dsh-home/auto-update',
    'dsh-home/profiles/web',
    'xdg/config',
    'xdg/cache',
    'xdg/data',
    'xdg/state',
    'tmp',
    'npm-cache',
    'pnpm-home',
    'pnpm-store',
    'pnpm-cache',
  ];
  for (const rel of dirs) {
    await mkdir(path.join(workDir, rel), { recursive: true });
  }
}

async function findFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function readJsonFile(filePath) {
  const text = await readFile(filePath, 'utf8');
  return JSON.parse(text);
}

export function parsePluginUninstallSubcommand(pluginHelpText) {
  const text = String(pluginHelpText ?? '');
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const match = /^\s+(remove|uninstall)(?:\s|$|<|\[|,)/.exec(line);
    if (match) return match[1];
  }
  const fallback = /\b(remove|uninstall)\b/.exec(text);
  if (fallback) return fallback[1];
  throw new Error('dsh plugin --help did not advertise a remove or uninstall subcommand.');
}

async function applyFixtureEnabledMatrix(profileDir) {
  const profilePkgPath = path.join(profileDir, 'package.json');
  const profilePkg = await readJsonFile(profilePkgPath);
  profilePkg.dsh = profilePkg.dsh && typeof profilePkg.dsh === 'object' ? profilePkg.dsh : {};
  profilePkg.dsh.profile = profilePkg.dsh.profile && typeof profilePkg.dsh.profile === 'object' ? profilePkg.dsh.profile : {};
  const currentBundles = Array.isArray(profilePkg.dsh.profile.bundles) ? [...profilePkg.dsh.profile.bundles] : [];
  const disabledSet = new Set(FIXTURE_PACKAGES.filter((pkg) => !pkg.initialEnabled).map((pkg) => pkg.name));
  const enabledRequired = [PRODUCT_PKG_NAME, ...FIXTURE_PACKAGES.filter((pkg) => pkg.initialEnabled).map((pkg) => pkg.name)];
  const nextBundles = currentBundles.filter((name) => !disabledSet.has(name));
  for (const name of enabledRequired) {
    if (!nextBundles.includes(name)) nextBundles.push(name);
  }
  profilePkg.dsh.profile.bundles = nextBundles;
  await writeFile(profilePkgPath, `${JSON.stringify(profilePkg, null, 2)}\n`, 'utf8');
  return profilePkg;
}

export async function uninstallFixturePlugin({ workDir, packageName, removeCommand = null, registryUrl = null }) {
  assertHostedCiRunner(workDir);
  if (!FIXTURE_PACKAGES.some((pkg) => pkg.name === packageName)) {
    throw new Error(`Refusing uninstall: ${String(packageName)} is not a known CI fixture package.`);
  }
  const dshHome = path.join(workDir, 'dsh-home');
  const profileDir = path.join(dshHome, 'profiles', 'web');
  const dshBin = path.join(workDir, 'tools', 'node_modules', '.bin', 'dsh');
  const cmd = removeCommand ?? (await readJsonFile(path.join(workDir, 'prep-summary.json'))).pluginUninstallCommand;
  if (cmd !== 'remove' && cmd !== 'uninstall') {
    throw new Error(`Refusing uninstall: unsupported subcommand ${String(cmd)}`);
  }
  const env = buildIsolatedEnv({ workDir, registryUrl });
  await runCommand(dshBin, ['plugin', '--profile', 'web', cmd, packageName], {
    cwd: workDir,
    env,
    timeoutMs: 120000,
  });
  const profilePkg = await readJsonFile(path.join(profileDir, 'package.json'));
  const deps = profilePkg.dependencies || {};
  const bundles = Array.isArray(profilePkg?.dsh?.profile?.bundles) ? profilePkg.dsh.profile.bundles : [];
  if (Object.hasOwn(deps, packageName)) {
    throw new Error(`Fixture ${packageName} still present in profile dependencies after ${cmd}.`);
  }
  if (bundles.includes(packageName)) {
    throw new Error(`Fixture ${packageName} still present in profile bundles after ${cmd}.`);
  }
  // Prune unreferenced fixture tarball from isolated pnpm store so reinstall genuinely fetches 1.0.0 from loopback registry.
  await runCommand('pnpm', ['store', 'prune'], { cwd: profileDir, env, timeoutMs: 60000 }).catch(() => {});
  return { packageName, command: cmd, dependencies: deps, bundles };
}

export async function reinstallFixturePlugin({ workDir, packageName, version = '1.0.0', registryUrl }) {
  assertHostedCiRunner(workDir);
  if (!FIXTURE_PACKAGES.some((pkg) => pkg.name === packageName)) {
    throw new Error(`Refusing reinstall: ${String(packageName)} is not a known CI fixture package.`);
  }
  if (version !== '1.0.0') {
    throw new Error(`Refusing reinstall: only version 1.0.0 is allowed, got ${String(version)}.`);
  }
  if (!registryUrl || !registryUrl.startsWith('http://127.0.0.1:')) {
    throw new Error('Refusing reinstall: registryUrl must bind to http://127.0.0.1.');
  }
  await writeIsolatedNpmrc({ workDir, registryUrl, scopedOnly: false });
  const dshHome = path.join(workDir, 'dsh-home');
  const profileDir = path.join(dshHome, 'profiles', 'web');
  const dshBin = path.join(workDir, 'tools', 'node_modules', '.bin', 'dsh');
  const env = buildIsolatedEnv({ workDir, registryUrl });
  await runCommand(dshBin, ['plugin', '--profile', 'web', 'add', '--save-exact', `${packageName}@${version}`], {
    cwd: workDir,
    env,
    timeoutMs: 180000,
  });
  await applyFixtureEnabledMatrix(profileDir);
  const profilePkg = await readJsonFile(path.join(profileDir, 'package.json'));
  const spec = profilePkg?.dependencies?.[packageName];
  if (spec !== '1.0.0') {
    throw new Error(`Reinstalled fixture ${packageName} must have exact spec "1.0.0", got ${JSON.stringify(spec)}`);
  }
  const installedPkg = await readJsonFile(path.join(profileDir, 'node_modules', ...packageName.split('/'), 'package.json'));
  if (installedPkg.version !== '1.0.0') {
    throw new Error(`Reinstalled fixture ${packageName} version must be 1.0.0, got ${installedPkg.version}`);
  }
  return { packageName, version: installedPkg.version, spec };
}

export async function prepareDshWeb({ workDir, repoDir }) {
  assertHostedCiRunner(workDir);
  const nodeVersion = assertNodeVersion();
  await ensureDirs(workDir);

  const dshHome = path.join(workDir, 'dsh-home');
  const profileDir = path.join(dshHome, 'profiles', 'web');
  const configPath = path.join(dshHome, 'auto-update', 'config.json');
  const toolsDir = path.join(workDir, 'tools');
  const packsDir = path.join(workDir, 'packs');
  const dshBin = path.join(toolsDir, 'node_modules', '.bin', 'dsh');
  const env = buildIsolatedEnv({ workDir });

  // Pre-write safe config BEFORE first plugin load so no background check/install runs.
  await writeFile(configPath, `${JSON.stringify(INITIAL_ALLOWLIST_CONFIG, null, 2)}\n`, 'utf8');

  // Install pinned official DSH CLI into isolated tools directory.
  await runCommand('npm', ['init', '-y'], { cwd: toolsDir, env, timeoutMs: 60000 });
  await runCommand(
    'npm',
    ['install', '--no-audit', '--no-fund', '--save-exact', `@deepseek-ai/dsh@${PINNED_DSH_VERSION}`],
    { cwd: toolsDir, env, timeoutMs: 300000 },
  );

  const dshPkg = await readJsonFile(path.join(toolsDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'));
  if (dshPkg.version !== PINNED_DSH_VERSION) {
    throw new Error(`Expected @deepseek-ai/dsh@${PINNED_DSH_VERSION}, got ${dshPkg.version}`);
  }

  // Ensure pnpm is available in the isolated environment.
  let pnpmVersion = null;
  try {
    const res = await runCommand('pnpm', ['--version'], { cwd: toolsDir, env, timeoutMs: 30000 });
    pnpmVersion = res.stdout.trim();
  } catch {
    await runCommand('npm', ['install', '--no-audit', '--no-fund', '--save-exact', 'pnpm'], {
      cwd: toolsDir,
      env,
      timeoutMs: 120000,
    });
    const res = await runCommand('pnpm', ['--version'], { cwd: toolsDir, env, timeoutMs: 30000 });
    pnpmVersion = res.stdout.trim();
  }

  // Verify actual CLI version and supported flags.
  const cliVersion = (await runCommand(dshBin, ['--version'], { cwd: workDir, env, timeoutMs: 30000 })).stdout.trim();
  const rootHelp = (await runCommand(dshBin, ['--help'], { cwd: workDir, env, timeoutMs: 30000 })).stdout;
  const webHelp = (await runCommand(dshBin, ['web', '--help'], { cwd: workDir, env, timeoutMs: 30000 })).stdout;
  const pluginHelp = (await runCommand(dshBin, ['plugin', '--help'], { cwd: workDir, env, timeoutMs: 30000 })).stdout;
  if (!cliVersion.includes(PINNED_DSH_VERSION)) {
    throw new Error(`Unexpected dsh CLI version output: ${cliVersion}`);
  }
  for (const flag of ['--host', '--port', '--no-open']) {
    if (!webHelp.includes(flag)) {
      throw new Error(`dsh web --help missing expected flag: ${flag}`);
    }
  }
  if (!pluginHelp.includes('--profile') && !rootHelp.includes('--profile')) {
    throw new Error('dsh CLI help missing expected --profile flag.');
  }
  const pluginUninstallCommand = parsePluginUninstallSubcommand(pluginHelp);

  // Pack the product from the current checkout and verify contents.
  const repoPkg = await readJsonFile(path.join(repoDir, 'package.json'));
  const packRes = await runCommand('npm', ['pack', '--pack-destination', packsDir], {
    cwd: repoDir,
    env,
    timeoutMs: 60000,
  });
  const packedFiles = await readdir(packsDir);
  const tgzName = packRes.stdout.trim().split(/\r?\n/).pop() || packedFiles.find((f) => f.endsWith('.tgz'));
  if (!tgzName || !tgzName.endsWith('.tgz')) {
    throw new Error(`Failed to locate packed product tarball in ${packsDir}`);
  }
  const tarballPath = path.join(packsDir, tgzName);
  const tarList = (await runCommand('tar', ['-tzf', tarballPath], { cwd: workDir, env, timeoutMs: 30000 })).stdout
    .split(/\r?\n/)
    .filter(Boolean);
  const requiredEntries = [
    'package/package.json',
    'package/index.js',
    'package/client.js',
    'package/cordis.patch.yml',
    'package/lib/scope.mjs',
    'package/lib/store.mjs',
    'package/lib/profile.mjs',
    'package/lib/restart.mjs',
    'package/icon.svg',
  ];
  for (const entry of requiredEntries) {
    if (!tarList.includes(entry)) {
      throw new Error(`Packed product tarball missing required entry: ${entry}`);
    }
  }
  for (const entry of tarList) {
    if (/^package\/(ci|\.local|\.github|test)(\/|$)/.test(entry)) {
      throw new Error(`Packed product tarball contains forbidden entry: ${entry}`);
    }
  }
  const packedPkgRaw = (await runCommand('tar', ['-xOf', tarballPath, 'package/package.json'], {
    cwd: workDir,
    env,
    timeoutMs: 30000,
  })).stdout;
  const packedPkg = JSON.parse(packedPkgRaw);
  if (packedPkg.name !== PRODUCT_PKG_NAME) {
    throw new Error(`Expected packed package name ${PRODUCT_PKG_NAME}, got ${packedPkg.name}`);
  }
  if (packedPkg.version !== repoPkg.version) {
    throw new Error(`Packed version ${packedPkg.version} does not match repo package.json ${repoPkg.version}`);
  }

  // Install local product tarball into isolated web profile.
  await runCommand(dshBin, ['plugin', '--profile', 'web', 'add', tarballPath], {
    cwd: workDir,
    env,
    timeoutMs: 300000,
  });

  // Start temporary loopback registry for installing fixture packages A-F at 1.0.0.
  const prepRegistry = await createFixtureRegistry({
    workDir,
    phase: 'prepare',
    allowTarball100: true,
  });
  let prepTarballDownloads = 0;
  try {
    await writeIsolatedNpmrc({ workDir, registryUrl: prepRegistry.url, scopedOnly: true });
    const fixtureSpecs = FIXTURE_PACKAGES.map((pkg) => `${pkg.name}@${pkg.installedVersion}`);
    await runCommand(dshBin, ['plugin', '--profile', 'web', 'add', '--save-exact', ...fixtureSpecs], {
      cwd: workDir,
      env,
      timeoutMs: 300000,
    });
    const violations = prepRegistry.getViolations();
    if (violations.length > 0) {
      throw new Error(`Fixture registry violation during prepare: ${JSON.stringify(violations)}`);
    }
    prepTarballDownloads = prepRegistry.getTarballDownloads().length;
  } finally {
    await prepRegistry.close();
  }

  // Verify profile dependencies and apply enabled matrix: A/B/C + product enabled, D/E/F disabled.
  const profilePkgPath = path.join(profileDir, 'package.json');
  const profilePkg = await readJsonFile(profilePkgPath);
  const deps = profilePkg.dependencies || {};

  const productSpec = deps[PRODUCT_PKG_NAME];
  if (typeof productSpec !== 'string' || !productSpec.startsWith('file:')) {
    throw new Error(`Expected product plugin to be installed from local file: spec, got ${JSON.stringify(productSpec)}`);
  }
  const fixtureSpecs = {};
  const installedFixtureVersions = {};
  for (const pkg of FIXTURE_PACKAGES) {
    const spec = deps[pkg.name];
    if (typeof spec !== 'string' || !/^1\.0\.0$/.test(spec)) {
      throw new Error(`Fixture ${pkg.name} must have exact registry spec "1.0.0", got ${JSON.stringify(spec)}`);
    }
    fixtureSpecs[pkg.name] = spec;
    const installedPkg = await readJsonFile(path.join(profileDir, 'node_modules', ...pkg.name.split('/'), 'package.json'));
    if (installedPkg.version !== '1.0.0') {
      throw new Error(`Installed fixture ${pkg.name} version must be 1.0.0, got ${installedPkg.version}`);
    }
    installedFixtureVersions[pkg.name] = installedPkg.version;
  }

  await applyFixtureEnabledMatrix(profileDir);

  const summary = {
    nodeVersion,
    dshVersion: dshPkg.version,
    dshCliVersion: cliVersion,
    dshEngines: dshPkg.engines || null,
    pnpmVersion,
    pluginUninstallCommand,
    productPackage: {
      name: packedPkg.name,
      version: packedPkg.version,
      spec: productSpec,
      tarballName: tgzName,
      entryCount: tarList.length,
    },
    profileDir,
    dshHome,
    configPath,
    fixtureSpecs,
    installedFixtureVersions,
    prepTarballDownloads,
    enabledFixtures: FIXTURE_PACKAGES.filter((pkg) => pkg.initialEnabled).map((pkg) => pkg.name),
    disabledFixtures: FIXTURE_PACKAGES.filter((pkg) => !pkg.initialEnabled).map((pkg) => pkg.name),
  };
  await writeFile(path.join(workDir, 'prep-summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  return summary;
}

export async function startDshWeb({ workDir, registryUrl, timeoutMs = 90000, onSpawn = null }) {
  assertHostedCiRunner(workDir);
  if (!registryUrl || !registryUrl.startsWith('http://127.0.0.1:')) {
    throw new Error('Verification registryUrl must bind to http://127.0.0.1.');
  }

  await writeIsolatedNpmrc({ workDir, registryUrl, scopedOnly: false });
  const port = await findFreeLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const dshHome = path.join(workDir, 'dsh-home');
  const profileDir = path.join(dshHome, 'profiles', 'web');
  const configPath = path.join(dshHome, 'auto-update', 'config.json');
  const logPath = path.join(dshHome, 'auto-update', 'log.ndjson');
  const prepSummaryPath = path.join(workDir, 'prep-summary.json');
  const pidPath = path.join(workDir, 'dsh-web.pid');
  const dshBin = path.join(workDir, 'tools', 'node_modules', '.bin', 'dsh');
  const env = buildIsolatedEnv({ workDir, registryUrl });

  const child = spawn(dshBin, ['web', '--host', '127.0.0.1', '--port', String(port), '--no-open'], {
    cwd: workDir,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (child.pid) {
    await writeFile(pidPath, `${child.pid}\n`, 'utf8').catch(() => {});
  }

  const secretValues = new Set();
  const redact = (text) => redactSecrets(text, secretValues);
  const redactedLines = [];
  const pending = { out: '', err: '' };
  let launchUrl = null;
  const urlPattern = new RegExp(`http://127\\.0\\.0\\.1:${port}(?:/[^\\s"'<>]*)?`, 'g');

  const recordSecretsFromUrl = (candidate) => {
    secretValues.add(candidate);
    try {
      const parsed = new URL(candidate);
      for (const [key, value] of parsed.searchParams.entries()) {
        if (/token|code|auth|secret/i.test(key) && value.length >= 6) secretValues.add(value);
      }
      if (parsed.hash) {
        const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ''));
        for (const [key, value] of hashParams.entries()) {
          if (/token|code|auth|secret/i.test(key) && value.length >= 6) secretValues.add(value);
        }
      }
    } catch {
      /* ignore malformed candidate */
    }
  };

  const inspectForLaunchUrl = (text) => {
    const urlMatches = text.match(urlPattern) || [];
    for (const candidate of urlMatches) {
      if (/token=|\/auth\/|code=/i.test(candidate)) {
        recordSecretsFromUrl(candidate);
      }
      if (!launchUrl || (/token=|\/auth\//i.test(candidate) && !/token=|\/auth\//i.test(launchUrl))) {
        launchUrl = candidate;
      }
    }
  };

  const pushCompleteLine = (line, stream) => {
    inspectForLaunchUrl(line);
    if (!line.trim()) return;
    redactedLines.push(`[${stream}] ${redact(line)}`);
    if (redactedLines.length > 120) redactedLines.shift();
  };

  const handleChunk = (chunk, stream) => {
    pending[stream] += chunk.toString('utf8');
    const parts = pending[stream].split(/\r?\n/);
    pending[stream] = parts.pop() ?? '';
    for (const line of parts) {
      pushCompleteLine(line, stream);
    }
    // Capture a launch URL emitted without a trailing newline once delimited by whitespace/quote.
    const partial = pending[stream];
    if (new RegExp(`http://127\\.0\\.0\\.1:${port}(?:/[^\\s"'<>]*)?[\\s"'<>]`).test(partial)) {
      inspectForLaunchUrl(partial);
    }
  };

  const flushStream = (stream) => {
    if (pending[stream]) {
      pushCompleteLine(pending[stream], stream);
      pending[stream] = '';
    }
  };

  child.stdout.on('data', (chunk) => handleChunk(chunk, 'out'));
  child.stderr.on('data', (chunk) => handleChunk(chunk, 'err'));
  child.stdout.once('end', () => flushStream('out'));
  child.stderr.once('end', () => flushStream('err'));

  let exitInfo = null;
  const exitPromise = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      flushStream('out');
      flushStream('err');
      exitInfo = { code, signal };
      resolve(exitInfo);
    });
  });

  const signalGroup = (sig) => {
    if (child.pid) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch {
        /* fallback to direct child */
      }
    }
    try {
      child.kill(sig);
    } catch {
      /* already exited */
    }
  };

  let stopPromise = null;
  const onSignal = () => {
    signalGroup('SIGTERM');
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  const stop = async ({ timeoutMs: stopTimeoutMs = 10000 } = {}) => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      try {
        if (exitInfo === null) {
          signalGroup('SIGTERM');
          const raced = await Promise.race([
            exitPromise,
            new Promise((resolve) => setTimeout(() => resolve(null), stopTimeoutMs)),
          ]);
          if (raced === null && exitInfo === null) {
            signalGroup('SIGKILL');
            await Promise.race([
              exitPromise,
              new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
            ]);
          }
        }
      } finally {
        process.removeListener('SIGTERM', onSignal);
        process.removeListener('SIGINT', onSignal);
        await unlink(pidPath).catch(() => {});
      }
    })();
    return stopPromise;
  };

  if (typeof onSpawn === 'function') {
    onSpawn({ pid: child.pid ?? null, stop, redact });
  }

  const getRedactedDiagnostics = () => redact(redactedLines.slice(-40).join('\n'));

  try {
    const deadline = Date.now() + timeoutMs;
    let serverReady = false;
    while (Date.now() < deadline) {
      if (exitInfo !== null) {
        throw new Error(`dsh web exited prematurely (${JSON.stringify(exitInfo)}):\n${getRedactedDiagnostics()}`);
      }
      if (!serverReady) {
        try {
          const res = await fetch(`${origin}/`, {
            redirect: 'manual',
            signal: AbortSignal.timeout(2000),
          });
          if (res.status > 0) {
            serverReady = true;
          }
        } catch {
          /* keep polling until timeout */
        }
      }
      if (serverReady && launchUrl) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, serverReady ? 200 : 400));
    }
    if (!serverReady || !launchUrl) {
      throw new Error(
        `dsh web did not become ready with launch URL at ${origin} within ${timeoutMs}ms ` +
        `(serverReady=${serverReady}, hasLaunchUrl=${Boolean(launchUrl)}):\n${getRedactedDiagnostics()}`,
      );
    }
  } catch (error) {
    await stop();
    throw new Error(redact(error instanceof Error ? error.message : String(error)));
  }

  return {
    port,
    origin,
    pid: child.pid ?? null,
    profileDir,
    dshHome,
    configPath,
    logPath,
    prepSummaryPath,
    redact,
    getRedactedDiagnostics,
    async authenticatePage(page) {
      const usedLaunchUrl = Boolean(launchUrl);
      const targetUrl = launchUrl || `${origin}/`;
      try {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      } catch (error) {
        const safeMsg = redact(error instanceof Error ? error.message : String(error));
        throw new Error(
          `[phase=auth-navigation] Failed to open DSH Web launch URL (usedLaunchUrl=${usedLaunchUrl}): ${safeMsg}\n` +
          `Diagnostics:\n${getRedactedDiagnostics()}`,
        );
      }
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      const authDeadline = Date.now() + 15000;
      let statusCode = null;
      let attempts = 0;
      while (true) {
        attempts += 1;
        try {
          statusCode = await page.evaluate(async () => {
            const res = await fetch('/dsh-auto-update/status', {
              credentials: 'same-origin',
              cache: 'no-store',
              signal: AbortSignal.timeout(10000),
            });
            return res.status;
          });
        } catch (error) {
          const safeMsg = redact(error instanceof Error ? error.message : String(error));
          throw new Error(
            `[phase=auth-status-check] Failed to query /dsh-auto-update/status after login ` +
            `(usedLaunchUrl=${usedLaunchUrl}, attempts=${attempts}): ${safeMsg}\n` +
            `Diagnostics:\n${getRedactedDiagnostics()}`,
          );
        }
        if (statusCode === 200) break;
        if ((statusCode !== 401 && statusCode !== 403) || Date.now() >= authDeadline) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (statusCode !== 200) {
        throw new Error(
          `[phase=auth-status-check] Normal DSH Web authentication bootstrap did not authorize /dsh-auto-update/status ` +
          `(HTTP ${statusCode}, usedLaunchUrl=${usedLaunchUrl}, attempts=${attempts}).\n` +
          `Diagnostics:\n${getRedactedDiagnostics()}`,
        );
      }
    },
    async readDiskConfig() {
      return readJsonFile(configPath);
    },
    async readDiskProfileState() {
      const pkg = await readJsonFile(path.join(profileDir, 'package.json'));
      const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [];
      const dependencies = pkg?.dependencies || {};
      const installedVersions = {};
      for (const fixture of FIXTURE_PACKAGES) {
        const modPkgPath = path.join(profileDir, 'node_modules', ...fixture.name.split('/'), 'package.json');
        try {
          const modPkg = await readJsonFile(modPkgPath);
          installedVersions[fixture.name] = modPkg.version;
        } catch (error) {
          if (error && error.code === 'ENOENT') {
            installedVersions[fixture.name] = null;
          } else {
            throw error;
          }
        }
      }
      return {
        bundles,
        dependencies,
        installedVersions,
        productSpec: dependencies[PRODUCT_PKG_NAME] ?? null,
      };
    },
    async readHostLogEntries() {
      try {
        const raw = await readFile(logPath, 'utf8');
        return raw
          .split(/\r?\n/)
          .filter((line) => line.trim())
          .map((line) => {
            try {
              return JSON.parse(line);
            } catch {
              return { raw: redact(line) };
            }
          });
      } catch (error) {
        if (error && error.code === 'ENOENT') return [];
        throw error;
      }
    },
    stop,
  };
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  const mode = process.argv[2];
  if (mode !== 'prepare') {
    throw new Error(`Unsupported command: ${String(mode)}. Expected "prepare".`);
  }
  const workDir = process.env.UI4B_WORK_DIR;
  const repoDir = process.env.UI4B_REPO_DIR;
  if (!repoDir || !path.isAbsolute(repoDir)) {
    throw new Error('Refusing prepare: UI4B_REPO_DIR must be an absolute path.');
  }
  const summary = await prepareDshWeb({ workDir, repoDir });
  console.log(JSON.stringify(summary, null, 2));
}
