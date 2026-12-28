// 读写当前 profile 的 pnpm-workspace.yaml，只管理顶层的 minimumReleaseAge。
// 冷静期是 pnpm 在执行安装时读取的，所以只存插件自己的 config 不会生效。
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const PROFILE_COOLDOWN_DEFAULT_MINUTES = 24 * 60;
export const PROFILE_COOLDOWN_MAX_MINUTES = 720 * 60;

export function profileCooldownPath(profileDir) {
  return join(profileDir, 'pnpm-workspace.yaml');
}

/** dshHome 是已经解析好的 DSH 数据目录（通常就是 ~/.dsh），不要在这里再拼一次 .dsh。 */
export function resolveProfileDir(env = process.env, dshHome = '') {
  const direct = typeof env.DSH_PROFILE_DIR === 'string' ? env.DSH_PROFILE_DIR.trim() : '';
  if (direct) return direct;
  const root =
    typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
      ? env.DSH_HOME.trim()
      : typeof dshHome === 'string' && dshHome.trim() !== ''
        ? dshHome.trim()
        : join(homedir(), '.dsh');
  const profile = typeof env.DSH_PROFILE === 'string' && env.DSH_PROFILE.trim() !== '' ? env.DSH_PROFILE.trim() : 'desktop';
  return join(root, 'profiles', profile);
}

export function parseCooldownMinutes(text) {
  const source = String(text || '').replace(/^\uFEFF/, '');
  const lines = source.split(/\r?\n/);
  for (const line of lines) {
    const match = /^minimumReleaseAge\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const value = match[1].replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, '');
    if (!/^\d+(?:\.\d+)?$/.test(value)) return null;
    return Math.round(Number(value));
  }
  return null;
}

/** @returns {Promise<{path:string,exists:boolean,configured:boolean,minutes:number|null,effectiveMinutes:number,warning?:string}>} */
export async function readProfileCooldown(profileDir) {
  const path = profileCooldownPath(profileDir);
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return {
        path,
        exists: false,
        configured: false,
        minutes: null,
        effectiveMinutes: PROFILE_COOLDOWN_DEFAULT_MINUTES,
      };
    }
    throw error;
  }
  const minutes = parseCooldownMinutes(text);
  if (minutes === null) {
    return {
      path,
      exists: true,
      configured: false,
      minutes: null,
      effectiveMinutes: PROFILE_COOLDOWN_DEFAULT_MINUTES,
      warning: 'pnpm-workspace.yaml 里没有有效的 minimumReleaseAge，暂按 pnpm 默认 24 小时',
    };
  }
  return { path, exists: true, configured: true, minutes, effectiveMinutes: minutes };
}

/**
 * 只改顶层 minimumReleaseAge，其他行和注释、换行符、BOM 原样保留。
 * 文件不存在时抛错，避免把别的 profile 配置误写坏。
 */
export async function writeProfileCooldown(profileDir, minutes) {
  const value = Math.round(Number(minutes));
  if (!Number.isFinite(value) || value < 0 || value > PROFILE_COOLDOWN_MAX_MINUTES) {
    throw new Error(`冷静期分钟数必须在 0–${PROFILE_COOLDOWN_MAX_MINUTES} 之间`);
  }
  const path = profileCooldownPath(profileDir);
  let original;
  try {
    original = await readFile(path, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error(`找不到当前 profile 的 pnpm-workspace.yaml：${path}（未改动任何设置）`);
    }
    throw error;
  }
  const bom = original.startsWith('\uFEFF');
  const text = bom ? original.slice(1) : original;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let found = false;
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(minimumReleaseAge\s*:\s*)([^#\r\n]*?)(\s*(?:#.*)?)$/.exec(lines[index]);
    if (!match) continue;
    lines[index] = `${match[1]}${value}${match[3]}`;
    found = true;
    break;
  }
  let next;
  if (found) {
    next = lines.join(eol);
  } else {
    const base = text === '' ? '' : text.endsWith('\n') ? text : `${text}${eol}`;
    next = `${base}minimumReleaseAge: ${value}${eol}`;
  }
  const output = `${bom ? '\uFEFF' : ''}${next}`;
  const before = parseCooldownMinutes(text);
  if (output === original) return { path, changed: false, before, after: value };
  const tmp = `${path}.dsh-cooldown-${process.pid}-${Date.now()}.tmp`;
  await writeFile(tmp, output, 'utf8');
  try {
    await rename(tmp, path);
  } catch (error) {
    try {
      await unlink(tmp);
    } catch {
      /* 清理失败不覆盖原错误 */
    }
    throw error;
  }
  return { path, changed: true, before, after: value };
}
