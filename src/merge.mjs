// 把任务分支合并进项目主目录当前分支（可选：推送到上游）。纯脚本，不经过模型。
// 规矩：能快进就快进；不能快进做普通合并，有冲突就 abort 恢复原状；不是快进的合并要验证通过才推送；
// 绝不强推、不自动 pull、不重试。任何情况都不抛错，结果里的 text 是给 router 看的中文说明。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const short = (h) => String(h || '').slice(0, 7);
const tailOf = (s, n = 1500) => { const t = String(s || '').trim(); return t.length > n ? '…' + t.slice(-n) : t; };

/** 异步执行一条命令，永不 reject。group = 超时时连同它起的子进程一起杀掉。 */
function run(cmd, args, { cwd, timeoutSec = 60, env = {}, group = false } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let all = '';
    let timedOut = false;
    let done = false;
    const finish = (code, extra = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out: out.trimEnd(), err: (err + extra).trim(), all: (all + extra).trim(), timedOut });
    };
    let child;
    let timer;
    try {
      child = spawn(cmd, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: group });
    } catch (e) { return finish(-1, String(e.message || e)); }
    timer = setTimeout(() => {
      timedOut = true;
      try { if (group) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }
    }, timeoutSec * 1000);
    const keep = (s) => (s.length > 40_000 ? s.slice(-20_000) : s);
    child.stdout.on('data', (d) => { out = keep(out + d); all = keep(all + d); });
    child.stderr.on('data', (d) => { err = keep(err + d); all = keep(all + d); });
    child.on('error', (e) => finish(-1, String(e.message || e)));
    child.on('close', (code) => finish(code ?? -1));
  });
}

// 同一个仓库的合并串行执行
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return next;
}

const IN_PROGRESS = [
  ['MERGE_HEAD', '有一个合并正在进行'], ['CHERRY_PICK_HEAD', '有一个 cherry-pick 正在进行'], ['REVERT_HEAD', '有一个 revert 正在进行'],
  ['rebase-merge', '有一个变基正在进行'], ['rebase-apply', '有一个变基（或 am）正在进行'], ['BISECT_LOG', '有一个 bisect 正在进行'],
  ['index.lock', '仓库的 index.lock 存在（另一个 git 操作正在进行，或上次异常退出留下的）'],
];

/** 生成给 router 看的事件正文。 */
export function describeMerge(r) {
  const where = `主目录 ${r.repo} 的 ${r.target || '当前分支'}`;
  const parts = [];
  const verifyLine = () => {
    const v = r.verify;
    if (!v) return '';
    if (v.ok) return `验证命令「${v.cmd}」通过（${v.sec}s）。`;
    return `验证命令「${v.cmd}」${v.timedOut ? `超时（超过 ${v.sec}s 被中止）` : `没有通过（${v.sec}s）`}。`;
  };
  const pushLine = () => {
    if (r.pushed && r.push) {
      const range = r.push.from ? `${r.push.from}..${r.push.to}${r.push.count === null ? '' : `，${r.push.count} 个提交`}` : `新建远端分支，到 ${r.push.to}`;
      return `已推送到 ${r.push.remote}/${r.push.ref}（${range}）。`;
    }
    if (r.pushSkipped) return `没有推送：${r.pushSkipped}。`;
    return '没有推送到远端（这次没有要求推送）。';
  };
  if (r.status === 'merged') {
    const how = r.ff ? '快进' : '普通合并，产生了一个合并提交';
    parts.push(`已把分支 ${r.branch} 合并进${where}（${how}，合进 ${r.commits} 个提交，${r.before} → ${r.after}）。`);
    if (verifyLine()) parts.push(verifyLine());
    parts.push(pushLine());
  } else if (r.status === 'already') {
    parts.push(`分支 ${r.branch} 早已包含在${where}里（HEAD ${r.after}），这次没有需要合并的。`);
    if (verifyLine()) parts.push(verifyLine());
    if (r.pushed || r.pushSkipped) parts.push(pushLine());
  } else if (r.status === 'conflict') {
    parts.push(`合并没有做成：分支 ${r.branch} 与${where}有冲突，冲突的文件：${r.conflicts.join('、') || '（没有列出）'}。`);
    parts.push(r.restored ? `已执行 git merge --abort，主目录恢复到合并前的状态（HEAD ${r.before}），没有留下任何改动。` : `git merge --abort 没有成功，主目录可能还停在合并中的状态，需要人工检查${r.reason ? `（${r.reason}）` : ''}。`);
    parts.push('要合并得先解决冲突（比如派任务在任务分支上把主目录的分支合进去、解决冲突后再合并）。');
    if (r.pushSkipped) parts.push(`没有推送：${r.pushSkipped}。`);
  } else if (r.status === 'refused') {
    parts.push(`没有合并，也没有改动任何东西：${r.reason}。`);
  } else if (r.status === 'verify-failed') {
    parts.push(`分支 ${r.branch} 合并进${where}后验证没有通过。${verifyLine()}`);
    parts.push(r.restored ? `已撤销这次合并，主目录回到合并前的状态（HEAD ${r.before}）；没有推送。` : `撤销合并没有成功，主目录现在停在 ${r.after}，需要人工检查${r.reason ? `（${r.reason}）` : ''}；没有推送。`);
    if (r.verify?.tail) parts.push(`验证输出的末尾：\n${r.verify.tail}`);
  } else {
    parts.push(`合并出错：${r.reason || '未知错误'}。`);
    if (r.before) parts.push(r.restored ? `主目录保持在合并前的状态（HEAD ${r.before}）。` : `主目录可能处于不完整的状态（当前 HEAD ${r.after || '未知'}），需要人工检查。`);
  }
  if (r.worktreeDirty) parts.push(`注意：任务的 worktree（${r.worktree}）里还有 ${r.worktreeDirty} 个文件的改动没有提交，这些不在这次合并里。`);
  if (r.cleanup) parts.push(r.cleanup.done ? `任务的 worktree（${r.worktree}）已清理${r.cleanup.reason ? `（${r.cleanup.reason}）` : ''}，分支 ${r.branch} 保留。` : `任务的 worktree（${r.worktree}）没有清理：${r.cleanup.reason}。`);
  return parts.join('\n');
}

/**
 * 合并结果已经在远端后清理任务的 worktree：只用 git worktree remove（不加 --force），分支保留。
 * 正被别的任务使用、有没提交的改动、不在任务分支上、或里面有没合并进去的提交时不动。永不抛错，返回 { done, reason }。
 * mayClean(path)：调用方判断这个目录现在能不能删（比如有没有运行中的任务在用），删之前那一刻才问。
 */
async function cleanWorktreeAfterPush({ repo, worktree, branch, head, mayClean, log }) {
  try {
    if (!fs.existsSync(worktree)) {
      await run('git', ['-C', repo, 'worktree', 'prune']);
      return { done: true, reason: '目录早已不在' };
    }
    if (fs.realpathSync(worktree) === fs.realpathSync(repo)) return { done: false, reason: '它就是主目录' };
    if (mayClean && !(await mayClean(worktree))) return { done: false, reason: '它正被运行中或排队的任务使用' };
    const ws = await run('git', ['-C', worktree, 'status', '--porcelain', '--untracked-files=all']);
    if (ws.code !== 0) return { done: false, reason: `读不到它的状态：${tailOf(ws.err, 200)}` };
    if (ws.out) return { done: false, reason: `里面有 ${ws.out.split('\n').length} 个文件的改动没有提交` };
    const sym = await run('git', ['-C', worktree, 'symbolic-ref', '-q', 'HEAD']);
    if (sym.code !== 0 || sym.out !== `refs/heads/${branch}`) return { done: false, reason: `它现在不在分支 ${branch} 上` };
    const wh = await run('git', ['-C', worktree, 'rev-parse', '--verify', '--quiet', 'HEAD']);
    if (wh.code !== 0 || !wh.out || !head) return { done: false, reason: '读不到它或主目录的 HEAD' };
    if ((await run('git', ['-C', repo, 'merge-base', '--is-ancestor', wh.out, head])).code !== 0) return { done: false, reason: '里面有没合并进去的提交' };
    const rm = await run('git', ['-C', repo, 'worktree', 'remove', worktree], { timeoutSec: 600 }); // 目录大时删得慢，别中途杀掉
    if (rm.code !== 0) {
      log(`worktree cleanup failed: ${worktree} — ${tailOf(rm.err, 300).split('\n')[0]}`);
      return { done: false, reason: `git worktree remove 失败：${tailOf(rm.err, 200).replace(/\s*\n\s*/g, ' / ') || `退出码 ${rm.code}`}` };
    }
    return { done: true, reason: '' };
  } catch (e) {
    log(`worktree cleanup error: ${worktree} — ${e?.message || e}`);
    return { done: false, reason: `清理出错：${e?.message || e}` };
  }
}

async function doMerge({ repo, branch, push = false, verify = '', worktree = '', cleanWorktree = false, mayClean = null, verifyTimeoutSec = 900, pushTimeoutSec = 120, log = () => {} }) {
  const r = {
    status: 'failed', ff: false, repo, branch, target: '', before: '', after: '', beforeFull: '', afterFull: '', commits: 0, conflicts: [],
    verify: null, pushed: false, push: null, pushSkipped: '', restored: false, reason: '', worktree, worktreeDirty: 0, cleanup: null, text: '',
  };
  const g = (...args) => run('git', ['-C', repo, ...args]);
  const done = (status, reason = '') => {
    r.status = status;
    if (reason) r.reason = reason;
    // 要求清理但没走到清理那一步：写明为什么没清理
    if (cleanWorktree && worktree && !r.cleanup) {
      r.cleanup = { done: false, reason: status !== 'merged' && status !== 'already' ? '合并没有成功' : !push ? '这次没有要求推送' : '合并结果没有推送到远端' };
    }
    r.text = describeMerge(r);
    log(`merge ${branch} -> ${repo}: ${status}${r.pushed ? ' (pushed)' : ''}${r.cleanup?.done ? ' (worktree cleaned)' : ''}${r.reason ? ` — ${r.reason.split('\n')[0]}` : ''}`);
    return r;
  };
  const refuse = (reason) => { if (push) r.pushSkipped = '没有合并'; return done('refused', reason); };
  const head = async () => (await g('rev-parse', 'HEAD')).out;
  const exists = async (name) => {
    const p = await g('rev-parse', '--git-path', name);
    return p.code === 0 && fs.existsSync(path.resolve(repo, p.out));
  };
  const cleanTracked = async () => { const s = await g('status', '--porcelain', '--untracked-files=no'); return s.code === 0 && !s.out; };

  // ---- 1. 前置检查：任何一条不满足都不动仓库 ----
  if (!repo || !fs.existsSync(repo)) return refuse(`项目目录 ${repo || '（未指定）'} 不存在`);
  if ((await g('rev-parse', '--show-toplevel')).code !== 0) return refuse(`${repo} 不是 git 仓库`);
  if (!branch || String(branch).startsWith('-')) return refuse(`分支名不合法：${branch || '（空）'}`);
  const sym = await g('symbolic-ref', '--short', '-q', 'HEAD');
  if (sym.code !== 0 || !sym.out) return refuse(`主目录 ${repo} 不在任何分支上（detached HEAD），不知道该合并进哪个分支`);
  r.target = sym.out;
  const h0 = await g('rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
  if (h0.code !== 0) return refuse(`主目录 ${repo} 还没有任何提交`);
  r.beforeFull = r.afterFull = h0.out;
  r.before = r.after = short(h0.out);
  let bs = await g('rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`);
  if (bs.code !== 0) return refuse(`分支 ${branch} 不存在`);
  const branchSha = bs.out;
  if (branch === r.target) return refuse(`要合并的分支 ${branch} 就是主目录当前所在的分支`);
  for (const [name, what] of IN_PROGRESS) if (await exists(name)) return refuse(`主目录 ${repo} 里${what}，等它结束或处理完再合并`);
  const st = await g('status', '--porcelain', '--untracked-files=no');
  if (st.code !== 0) return refuse(`读不到主目录 ${repo} 的状态：${tailOf(st.err, 300)}`);
  if (st.out) return refuse(`主目录 ${repo} 有未提交的改动（${st.out.split('\n').length} 个文件：${st.out.split('\n').slice(0, 5).map((l) => l.slice(3)).join('、')}${st.out.split('\n').length > 5 ? ' 等' : ''}），先提交或处理掉再合并`);

  // 任务 worktree 里没提交的改动不会被合并：提醒
  if (worktree && fs.existsSync(worktree)) {
    const ws = await run('git', ['-C', worktree, 'status', '--porcelain']);
    if (ws.code === 0 && ws.out) r.worktreeDirty = ws.out.split('\n').length;
  }

  // ---- 2 / 3. 合并 ----
  let merged = false; // 这次有没有产生合并（快进或合并提交）
  if ((await g('merge-base', '--is-ancestor', branchSha, 'HEAD')).code === 0) {
    r.status = 'already';
  } else {
    r.commits = Number((await g('rev-list', '--count', `HEAD..${branchSha}`)).out) || 0;
    r.ff = (await g('merge-base', '--is-ancestor', 'HEAD', branchSha)).code === 0;
    let m;
    if (r.ff) m = await run('git', ['-C', repo, 'merge', '--ff-only', '--quiet', branch], { timeoutSec: 300 });
    else {
      // 仓库没配提交身份时用 botproxy 兜底
      const ident = (await g('var', 'GIT_COMMITTER_IDENT')).code === 0 && (await g('var', 'GIT_AUTHOR_IDENT')).code === 0;
      const id = ident ? [] : ['-c', 'user.name=botproxy', '-c', 'user.email=botproxy@localhost'];
      m = await run('git', ['-C', repo, ...id, 'merge', '--no-ff', '--no-edit', '--quiet', branch], { timeoutSec: 300 });
    }
    if (m.code !== 0) {
      const conflicts = (await g('diff', '--name-only', '--diff-filter=U')).out.split('\n').filter(Boolean);
      const inMerge = await exists('MERGE_HEAD');
      let abortErr = '';
      if (inMerge) { const a = await g('merge', '--abort'); if (a.code !== 0) abortErr = tailOf(a.err, 300); }
      r.afterFull = await head();
      r.after = short(r.afterFull);
      r.restored = r.afterFull === r.beforeFull && !(await exists('MERGE_HEAD')) && await cleanTracked();
      if (push) r.pushSkipped = '合并没有做成';
      if (conflicts.length) { r.conflicts = conflicts; return done('conflict', abortErr); }
      return done('failed', `git merge 失败：${tailOf(m.all, 600) || `退出码 ${m.code}`}${m.timedOut ? '（超时）' : ''}${abortErr ? `；git merge --abort 也失败：${abortErr}` : ''}`);
    }
    merged = true;
    r.status = 'merged';
    r.afterFull = await head();
    r.after = short(r.afterFull);
  }

  // ---- 上游 ----
  let up = null; // { remote, ref, tracking /* 本地记录的远端引用，可能为空 */ }
  if (push) {
    const remote = (await g('config', '--get', `branch.${r.target}.remote`)).out;
    const mref = (await g('config', '--get', `branch.${r.target}.merge`)).out;
    if (remote && remote !== '.' && mref.startsWith('refs/heads/')) {
      const ref = mref.slice('refs/heads/'.length);
      const tr = await g('rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${ref}^{commit}`);
      up = { remote, ref, tracking: tr.code === 0 ? tr.out : '' };
    }
  }
  const ahead = up?.tracking ? Number((await g('rev-list', '--count', `${up.tracking}..HEAD`)).out) || 0 : null; // null = 不知道

  // ---- 4. 验证：不是快进的合并；或者分支早已合入、现在要推送、而主目录的树不等于任务分支测过的那棵 ----
  const untested = merged ? !r.ff : (push && Boolean(up) && ahead !== 0 && r.afterFull !== branchSha);
  if (untested && verify) {
    const t0 = Date.now();
    const v = await run('sh', ['-c', verify], { cwd: repo, timeoutSec: verifyTimeoutSec, env: { CI: '1' }, group: true });
    const sec = Math.round((Date.now() - t0) / 100) / 10;
    r.verify = { cmd: verify, ok: v.code === 0 && !v.timedOut, sec, timedOut: v.timedOut, tail: tailOf(v.all) };
    if (!r.verify.ok) {
      if (push) r.pushSkipped = '验证没有通过';
      if (!merged) return done('already'); // 没有合并可撤销，只是不推送
      // 只在 HEAD 还是我们刚产生的合并提交时才回退
      const now = await head();
      if (now === r.afterFull) {
        const rs = await g('reset', '--hard', '--quiet', r.beforeFull);
        if (rs.code !== 0) r.reason = tailOf(rs.err, 300);
      } else r.reason = `验证期间主目录的 HEAD 被改动了（现在是 ${short(now)}），没有回退`;
      const fin = await head();
      r.restored = fin === r.beforeFull && !(await exists('MERGE_HEAD'));
      r.afterFull = fin;
      r.after = short(fin);
      return done('verify-failed');
    }
  }

  // ---- 5. 推送 ----
  let onRemote = false; // 合并结果已经在远端：这次推送成功，或上游早已包含
  if (push) {
    if (!up) r.pushSkipped = `主目录的分支 ${r.target} 没有设置上游分支，不知道推到哪里`;
    else if (untested && !verify) r.pushSkipped = '不是快进的合并，没有配置验证命令（router.merge.verify），按规定没有推送';
    else if (ahead === 0) { onRemote = true; r.pushSkipped = `上游 ${up.remote}/${up.ref} 已经包含这些提交，没有需要推送的`; }
    else {
      const now = await head();
      const p = await run('git', ['-C', repo, 'push', up.remote, `${now}:refs/heads/${up.ref}`], { timeoutSec: pushTimeoutSec });
      if (p.code === 0) {
        r.pushed = onRemote = true;
        const count = up.tracking ? Number((await g('rev-list', '--count', `${up.tracking}..${now}`)).out) : null;
        r.push = { remote: up.remote, ref: up.ref, from: short(up.tracking), to: short(now), count: Number.isFinite(count) ? count : null };
      } else {
        r.pushSkipped = `git push 被拒绝或失败${p.timedOut ? `（超过 ${pushTimeoutSec}s）` : ''}，本地的合并保留着，没有自动 pull 或重试：${tailOf(p.all, 400).replace(/\s*\n\s*/g, ' / ') || `退出码 ${p.code}`}`;
      }
    }
  }

  // ---- 6. 清理任务 worktree：只在合并结果已经在远端时；失败只记下原因，不影响合并结果 ----
  if (cleanWorktree && worktree && onRemote) r.cleanup = await cleanWorktreeAfterPush({ repo, worktree, branch, head: await head(), mayClean, log });
  return done(r.status);
}

/**
 * 把任务分支合并进 repo 当前检出的分支，可选推送。永不抛错；返回的 text 是给 router 看的说明。
 * status：merged | already | conflict | refused | verify-failed | failed
 */
export async function mergeBranch(opts = {}) {
  let key = String(opts.repo || '');
  try { key = fs.realpathSync(key); } catch { /* 不存在的目录在 doMerge 里拒绝 */ }
  const safeLog = (...a) => { try { (opts.log || (() => {}))(...a); } catch { /* 日志出错不影响合并 */ } };
  return withLock(key, async () => {
    try { return await doMerge({ ...opts, log: safeLog }); } catch (e) {
      const r = {
        status: 'failed', ff: false, repo: opts.repo, branch: opts.branch, target: '', before: '', after: '', commits: 0, conflicts: [], verify: null,
        pushed: false, push: null, pushSkipped: opts.push ? '合并出错' : '', restored: false, reason: tailOf(e?.stack || e?.message || e, 600), worktree: opts.worktree || '', worktreeDirty: 0,
        cleanup: opts.cleanWorktree && opts.worktree ? { done: false, reason: '合并出错' } : null, text: '',
      };
      // 出错时如果停在合并中，尽量恢复
      try {
        const g = (...a) => run('git', ['-C', opts.repo, ...a]);
        const p = await g('rev-parse', '--git-path', 'MERGE_HEAD');
        if (p.code === 0 && fs.existsSync(path.resolve(opts.repo, p.out))) await g('merge', '--abort');
        r.after = short((await g('rev-parse', 'HEAD')).out);
      } catch { /* 尽力而为 */ }
      r.text = describeMerge(r);
      safeLog(`merge ${opts.branch} -> ${opts.repo}: failed — ${r.reason.split('\n')[0]}`);
      return r;
    }
  });
}
