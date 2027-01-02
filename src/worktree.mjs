// 改代码的任务各用一个 git worktree，互不干扰，也不碰项目主目录里没提交的改动。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** dir 在 git 仓库里时返回 { root, rel }（rel 是 dir 相对仓库根的路径），否则 null。 */
export function repoInfo(dir) {
  try {
    const root = fs.realpathSync(git(dir, 'rev-parse', '--show-toplevel'));
    git(dir, 'rev-parse', '--verify', 'HEAD'); // 没有任何提交的仓库建不了 worktree
    return { root, rel: path.relative(root, fs.realpathSync(dir)) };
  } catch { return null; }
}

/** 从主目录当前的 HEAD 建一个新分支的 worktree。 */
export function createWorktree({ repo, rel, worktreeRoot, id, reusePath }) {
  const base = git(repo, 'rev-parse', 'HEAD');
  // 分支名就是任务号；同名分支或目录已存在（比如状态文件被清过）时加序号
  const taken = (n) => {
    try { git(repo, 'show-ref', '--verify', '--quiet', `refs/heads/botproxy/${n}`); return true; } catch { /* 分支不存在 */ }
    return !reusePath && fs.existsSync(path.join(worktreeRoot, path.basename(repo), n));
  };
  let leaf = id;
  for (let i = 2; taken(leaf); i++) leaf = `${id}-${i}`;
  const branch = `botproxy/${leaf}`;
  const wtPath = reusePath || path.join(worktreeRoot, path.basename(repo), leaf);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  git(repo, 'worktree', 'add', '-b', branch, wtPath, base);
  return { repo, path: wtPath, branch, base, runDir: path.join(wtPath, rel || '') };
}

/** 任务结束后：这个 worktree 里有多少新提交、多少没提交的改动。 */
export function summarize(wt) {
  try {
    const commits = Number(git(wt.path, 'rev-list', '--count', `${wt.base}..HEAD`));
    const status = git(wt.path, 'status', '--porcelain', '--untracked-files=normal');
    const dirty = status ? status.split('\n').length : 0;
    const branch = git(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD');
    return { commits, dirty, branch };
  } catch { return null; }
}

/**
 * 安全清理：只在没有未提交改动时移除 worktree，只在分支没有独有提交（或已合并）时删分支。
 * 返回 { removed, branchDeleted, reason }。
 */
export function removeWorktree(wt, merge) {
  const out = { removed: false, branchDeleted: false, reason: '' };
  if (fs.existsSync(wt.path)) {
    try { git(wt.repo, 'worktree', 'remove', wt.path); out.removed = true; } catch (e) {
      out.reason = '里面有没提交的改动，没有移除';
      return out;
    }
  } else {
    try { git(wt.repo, 'worktree', 'prune'); } catch { /* 忽略 */ }
    out.removed = true;
  }
  // -d 检查的是任务分支自己的上游。只推了任务分支时也可能成功，squash 后反而可能失败。
  if (merge?.landed && merge.upstream) return out;
  if (merge?.unmerged || merge?.changed) {
    out.reason = merge.changed ? merge.blocker : `分支 ${wt.branch} 有还没合并的提交，保留`;
    return out;
  }
  try { git(wt.repo, 'branch', '-d', wt.branch); out.branchDeleted = true; } catch {
    out.reason = 'git branch -d 未能安全删除分支，已保留';
  }
  return out;
}
