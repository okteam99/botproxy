// 任务的「跑完」和「关闭」是两回事：子代理进程退出只是跑完（status 变成 done / failed / …），
// 这件事有没有了结（分支合并了没有、推送了没有、还有没有事等用户决定）了结了才关闭（closedAt）：已了结的由 router 在任务结束 / 合并成功那一轮直接关，有遗留的要 owner 同意。
// 跑完而没关闭的任务叫「待关闭」：话题保持 Pin，继续出现在【任务状态】和任务概况里。
import fs from 'node:fs';
import { git } from './worktree.mjs';
import { checkMerge } from './merge-check.mjs';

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

/** 说明和阻塞项分开。主目录无法快进不影响已经在上游合入的任务关闭。 */
export async function checkClose(t, fetches) {
  const blockers = [];
  const wt = t.worktree;
  let merge;
  if (wt && (t.mode || 'write') !== 'read') {
    if (wt.base) merge = await checkMerge(wt, fetches);
    if (!t.worktreeRemoved && fs.existsSync(wt.path)) {
      const s = tryGit(wt.path, 'status', '--porcelain', '--untracked-files=normal');
      if (s) blockers.push(`worktree 里有 ${s.split('\n').length} 个文件的改动没提交（${wt.path}）`);
    }
    if (merge?.blocker) blockers.push(merge.blocker);
  }
  if (t.waiting) blockers.push(`还有等你决定的事：${t.waiting}`);
  return { blockers, merge, note: merge?.note || '' };
}

export async function closeBlockers(t) {
  return (await checkClose(t)).blockers;
}

/** 「是否关闭这个任务」这一问本身不算等用户决定的事（否则它会反过来拦住关闭）。 */
export const isCloseQuestion = (s) => /关闭/.test(String(s || ''))
  && !String(s).replace(/(是否|要不要|可以|可不可以|能不能|可否|需不需要)?(现在|就|把)?(这个|该|本|此)?(任务|话题)?(现在)?(可以|能)?关闭(掉)?(这个|该|本|此)?(任务|话题)?(了)?(吗|么|呢)?/g, '').replace(/[\s，,。.？?！!：:]/g, '');
