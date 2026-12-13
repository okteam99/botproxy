// 自动升级：代码和 skill 在同一个 git 仓库里，升级就是把仓库快进到远端最新。
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export function sh(cmd, args, timeout = 20_000) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
}

export function version() {
  try { return sh('git', ['rev-parse', '--short', 'HEAD']); } catch { return '未知'; }
}

export function headCommit() {
  try { return sh('git', ['rev-parse', 'HEAD']); } catch { return ''; }
}

/**
 * 把本机的 botproxy（代码和 skill 是同一个仓库）更新到远端最新。
 * 只做快进：本地有改动、有未推送的提交或连不上远端时不动，并说明原因。
 * 返回 { updated, note }。
 */
export function selfUpdate() {
  let before;
  try {
    before = sh('git', ['rev-parse', 'HEAD']);
    sh('git', ['rev-parse', '--abbrev-ref', '@{upstream}']);
  } catch { return { updated: false, note: '不是带上游分支的 git 仓库，跳过更新检查。' }; }
  try { sh('git', ['fetch', '--quiet'], 30_000); } catch { return { updated: false, note: '连不上远端，沿用本地版本。' }; }
  const behind = Number(sh('git', ['rev-list', '--count', 'HEAD..@{upstream}']));
  if (behind === 0) return { updated: false, note: `已是最新（${before.slice(0, 7)}）。` };
  if (sh('git', ['status', '--porcelain', '--untracked-files=no'])) return { updated: false, note: `远端有 ${behind} 个新提交，但本地有未提交的改动，没有更新。` };
  if (Number(sh('git', ['rev-list', '--count', '@{upstream}..HEAD'])) > 0) return { updated: false, note: `远端有 ${behind} 个新提交，但本地有未推送的提交，没有更新。` };
  try { sh('git', ['merge', '--ff-only', '--quiet', '@{upstream}']); } catch (e) { return { updated: false, note: `更新失败：${String(e.stderr || e.message).trim()}` }; }
  const after = sh('git', ['rev-parse', 'HEAD']);
  const changed = sh('git', ['diff', '--name-only', before, after]).split('\n');
  if (changed.includes('package-lock.json') || changed.includes('package.json')) {
    try { sh('npm', ['install', '--silent'], 180_000); } catch (e) { return { updated: true, note: `已更新到 ${after.slice(0, 7)}，但 npm install 失败：${String(e.stderr || e.message).trim().slice(-300)}` }; }
  }
  return { updated: true, note: `已更新 ${before.slice(0, 7)} → ${after.slice(0, 7)}（${behind} 个提交）。`, skillChanged: changed.some((f) => f.startsWith('skill/')) };
}

