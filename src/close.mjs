// 任务的「跑完」和「关闭」是两回事：子代理进程退出只是跑完（status 变成 done / failed / …），
// 这件事有没有了结（分支合并了没有、推送了没有、还有没有事等用户决定）了结了才关闭（closedAt）：已了结的由 router 在任务结束 / 合并成功那一轮直接关，有遗留的要 owner 同意。
// 跑完而没关闭的任务叫「待关闭」：话题保持 Pin，继续出现在【任务状态】和任务概况里。
import fs from 'node:fs';
import { git } from './worktree.mjs';

/** 还没结束：在跑，或在排队等名额（超过并发上限时进入排队，有名额时自动启动）。 */
export const isActive = (t) => Boolean(t) && (t.status === 'running' || t.status === 'queued');

/** 待关闭：进程已经结束，但还没有关闭。 */
export const isOpen = (t) => Boolean(t) && !isActive(t) && !t.closedAt;

/**
 * 升级前已经结束的任务一律视为已关闭，只做一次（state.data.closeSince 记下启用的时间）。
 * 要在「把上次还在跑的任务记为 lost」之前调用：那些任务算升级之后才结束的，照常待关闭。
 */
export function migrateClosed(state, now = Date.now()) {
  if (state.data.closeSince) return 0;
  let n = 0;
  for (const t of Object.values(state.data.tasks || {})) {
    if (isActive(t) || t.closedAt) continue;
    t.closedAt = t.endedAt || now;
    t.closedBy = 'legacy';
    delete t.waiting;
    n++;
  }
  state.data.closeSince = now;
  return n;
}

/** 已关闭（或已取消）的任务不再等谁决定：给它设 waiting 的路径都拦掉了，这里只在加载时清掉以前留下的。返回清掉了几条。 */
export const isGone = (t) => Boolean(t) && (Boolean(t.closedAt) || t.status === 'cancelled');
export function clearClosedWaiting(state) {
  let n = 0;
  for (const t of Object.values(state.data.tasks || {})) if (t.waiting && isGone(t)) { delete t.waiting; n++; }
  return n;
}

const tryGit = (dir, ...args) => { try { return git(dir, ...args); } catch { return null; } };
const count = (dir, range) => { const v = tryGit(dir, 'rev-list', '--count', range); return v === null || v === '' ? null : Number(v); };

/**
 * 这个任务还有哪些没了结的事（每项一句话）。只用只读的 git 命令；哪一项查不了（worktree 或分支已经没了、不是 git 仓库）就跳过那一项。
 *  1. worktree 里有未提交的改动
 *  2. 任务分支上有提交还没合并进项目主目录当前分支
 *  3. 分支已合并，但这些提交还没推送到主目录当前分支的上游（没有上游就跳过）
 *  4. 任务上还有等用户决定的事（waiting）
 */
export function closeBlockers(t) {
  const out = [];
  const wt = t.worktree;
  if (wt && (t.mode || 'write') !== 'read') {
    if (!t.worktreeRemoved && fs.existsSync(wt.path)) {
      const s = tryGit(wt.path, 'status', '--porcelain');
      if (s) out.push(`worktree 里有 ${s.split('\n').length} 个文件的改动没提交（${wt.path}）`);
    }
    const tip = tryGit(wt.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${wt.branch}`);
    const head = tryGit(wt.repo, 'rev-parse', '--verify', '--quiet', 'HEAD');
    // 分支上没有自己的提交（任务没改出东西）时，合并和推送都无从谈起
    const own = tip && head && wt.base ? count(wt.repo, `${wt.base}..${tip}`) : null;
    if (own) {
      const cur = tryGit(wt.repo, 'rev-parse', '--abbrev-ref', 'HEAD') || 'HEAD';
      const unmerged = count(wt.repo, `${head}..${tip}`);
      if (unmerged) out.push(`分支 ${wt.branch} 有 ${unmerged} 个提交还没合并进主目录当前分支 ${cur}`);
      else if (unmerged === 0) {
        const up = tryGit(wt.repo, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}');
        // 以本机记录的上游位置为准（不联网）；任务的提交已经在上游里就不算
        if (up && count(wt.repo, `${up}..${tip}`)) {
          out.push(`分支已合并，但主目录当前分支 ${cur} 有 ${count(wt.repo, `${up}..${head}`) || '若干'} 个提交还没推送到 ${up}`);
        }
      }
    }
  }
  if (t.waiting) out.push(`还有等你决定的事：${t.waiting}`);
  return out;
}

/** 「是否关闭这个任务」这一问本身不算等用户决定的事（否则它会反过来拦住关闭）。 */
export const isCloseQuestion = (s) => /关闭/.test(String(s || ''))
  && !String(s).replace(/(是否|要不要|可以|可不可以|能不能|可否|需不需要)?(现在|就|把)?(这个|该|本|此)?(任务|话题)?(现在)?(可以|能)?关闭(掉)?(这个|该|本|此)?(任务|话题)?(了)?(吗|么|呢)?/g, '').replace(/[\s，,。.？?！!：:]/g, '');
