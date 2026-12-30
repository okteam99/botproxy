// 任务分支的合入状态。和显式合并共用仓库锁，避免快进插进合并、验证或回退中间。
import fs from 'node:fs';
import path from 'node:path';
import { run, withRepoLock, IN_PROGRESS } from './git-run.mjs';

const git = (repo, ...args) => run('git', ['-C', repo, ...args]);
async function read(repo, ...args) {
  const r = await git(repo, ...args);
  return r.code === 0 ? r.out : null;
}

// squash 后上游可能又改了相同的行。把整个任务的 patch-id 与上游历史逐个比对。
// 补丁走管道，避免大 diff 被 run 的输出长度上限截断。引用只通过位置参数传入。
async function hasSquash(repo, target, tip) {
  const pipe = (script, ...args) => run('sh', ['-c', script, 'sh', ...args], { cwd: repo, group: true, timeoutSec: 15 });
  const diff = await pipe('git diff --no-renames --binary "$1...$2" | git patch-id --stable', target, tip);
  const id = diff.out.split(' ')[0];
  if (diff.code !== 0 || !/^[a-f0-9]{40,64}$/.test(id)) return false;
  const match = await pipe('git log --no-merges --no-renames --binary -p --format=%H "$1..$2" | git patch-id --stable | grep -q "^$3 "', tip, target, id);
  return match.code === 0;
}

async function remaining(repo, target, tip) {
  const count = await read(repo, 'rev-list', '--count', `${target}..${tip}`);
  if (count === null) return null;
  if (count === '0') return 0;
  // cherry 能识别逐条 cherry-pick / rebase，跳过合并提交。输出被截断或含合并提交时不能凭空认定已合入。
  const cherry = await read(repo, 'cherry', target, tip);
  const rows = cherry?.split('\n') || [];
  const missing = rows.length === Number(count) && rows.every(l => /^[+-] [0-9a-f]+$/.test(l))
    ? rows.filter(l => l.startsWith('+')).length : Number(count);
  if (!missing) return 0;
  // 多个提交 squash 后单条 patch-id 对不上。用 Git 三方合并整个分支，
  // 只有无冲突且结果与上游树完全相同才算已合入。不碰工作区、索引或引用。
  const tree = await read(repo, 'merge-tree', '--write-tree', target, tip);
  if (tree && tree === await read(repo, 'rev-parse', `${target}^{tree}`)) return 0;
  if (Number(count) > 1 && await hasSquash(repo, target, tip)) return 0;
  return missing;
}

async function fastForward(repo, cur, head, upstream, target) {
  if (head === target) return '';
  const skip = why => `主目录 ${cur} 未快进（${why}）`;
  const ancestor = await git(repo, 'merge-base', '--is-ancestor', head, target);
  if (ancestor.code !== 0) return skip(ancestor.code === 1 ? '本地有独有提交' : '无法确认本地提交状态');
  for (const [name, why] of IN_PROGRESS) {
    const file = await read(repo, 'rev-parse', '--git-path', name);
    if (!file || fs.existsSync(path.resolve(repo, file))) return skip(file ? why : '无法检查仓库状态');
  }
  const status = await read(repo, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none');
  if (status !== '') return skip(status ? '有未提交改动' : '读不到工作区状态');
  if (await read(repo, 'symbolic-ref', '-q', 'HEAD') !== `refs/heads/${cur}` || await read(repo, 'rev-parse', 'HEAD') !== head) {
    return skip('检查期间主目录分支或 HEAD 已变化');
  }
  const ff = await git(repo, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', '--quiet', target);
  return ff.code === 0 ? `主目录 ${cur} 已快进到 ${upstream}` : skip('git merge --ff-only 失败');
}

// 调用方已持有仓库锁。同一轮检查多个待关闭任务时，同一上游只 fetch 一次。
export async function inspectBranch({ repo, branch, base }, fetches = new Map()) {
  const tip = await read(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`);
  const head = await read(repo, 'rev-parse', '--verify', '--quiet', 'HEAD');
  if (!tip || !head) return null;
  if (base && !Number(await read(repo, 'rev-list', '--count', `${base}..${tip}`))) return null;
  const ref = await read(repo, 'symbolic-ref', '-q', 'HEAD');
  const cur = ref?.replace(/^refs\/heads\//, '') || 'HEAD';
  const info = ref && await read(repo, 'for-each-ref', '--format=%(upstream) %(upstream:short) %(upstream:remotename) %(upstream:remoteref)', ref);
  const [tracking, upstream, remote, source] = (info || '').split(' ');
  let target, note = '';
  if (tracking && remote && remote !== '.' && source) {
    const key = JSON.stringify([repo, remote, source]);
    if (!fetches.has(key)) {
      fetches.set(key, run('git', ['-C', repo, 'fetch', '--quiet', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules', '--', remote, source],
        { timeoutSec: 10, group: true }));
    }
    const fetch = await fetches.get(key);
    if (fetch.code === 0) target = await read(repo, 'rev-parse', '--verify', '--quiet', tracking);
    if (!target) note = `git fetch ${fetch.timedOut ? '超时' : '失败'}，仅按本地主目录 ${cur} 比较`;
  }

  const state = { tip, head, cur, upstream, note };
  const missing = target ? await remaining(repo, target, tip) : null;
  if (target && missing === null) state.note = `无法比较上游 ${upstream}，仅按本地主目录 ${cur} 比较`;
  // fetch 期间任务分支可能又有提交，不能按之前的快照放行关闭或清理。
  if (tracking && (await read(repo, 'rev-parse', '--verify', `refs/heads/${branch}`) !== tip
      || await read(repo, 'symbolic-ref', '-q', 'HEAD') !== ref || await read(repo, 'rev-parse', 'HEAD') !== head)) {
    return { ...state, changed: true, blocker: '检查期间主目录或任务分支发生变化，请重新检查' };
  }
  if (missing === 0) {
    state.remoteMerged = true;
    state.note = await fastForward(repo, cur, head, upstream, target);
    return state;
  }
  const local = await read(repo, 'rev-list', '--count', `${head}..${tip}`);
  if (local === null) return null;
  if (Number(local)) {
    state.unmerged = missing ?? Number(local);
    const into = missing === null ? `主目录当前分支 ${cur}` : `上游 ${upstream}`;
    state.blocker = `分支 ${branch} 有 ${state.unmerged} 个提交还没合并进${into}`;
  } else if (tracking) {
    // 只在本机合并、尚未推送的任务仍须拦住。fetch 失败时沿用本机记录的上游位置。
    const unpushed = missing ?? Number(await read(repo, 'rev-list', '--count', `${tracking}..${tip}`));
    if (unpushed) {
      const ahead = await read(repo, 'rev-list', '--count', `${tracking}..${head}`);
      state.blocker = `分支已合并，但主目录当前分支 ${cur} 有 ${ahead || '若干'} 个提交还没推送到 ${upstream}`;
    }
  }
  return state;
}

export function checkMerge(wt, fetches) {
  return withRepoLock(wt.repo, () => inspectBranch(wt, fetches));
}
