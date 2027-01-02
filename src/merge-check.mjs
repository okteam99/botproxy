// 任务分支的合入状态。和显式合并共用仓库锁，避免快进插进合并、验证或回退中间。
import fs from 'node:fs';
import path from 'node:path';
import { run, withRepoLock, IN_PROGRESS } from './git-run.mjs';
import { findUnlanded, describeCommits } from './landed.mjs';

const git = (repo, ...args) => run('git', ['-C', repo, ...args]);
async function read(repo, ...args) {
  const r = await git(repo, ...args);
  return r.code === 0 ? r.out : null;
}

// 除了主目录跟踪的上游，改动进了这几个长期分支也算有着落（远端默认分支另外从 <remote>/HEAD 读）。
const SHARED = ['main', 'master', 'staging'];

const refresh = (fetches, repo, remote, sources) => {
  const key = JSON.stringify([repo, remote, ...sources]);
  if (!fetches.has(key)) {
    fetches.set(key, run('git', ['-C', repo, 'fetch', '--quiet', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules', '--', remote, ...sources],
      { timeoutSec: 10, group: true }));
  }
  return fetches.get(key);
};

/**
 * 刷新上游和别的落点，平常一次 fetch 取完。返回 { up: 上游那次 fetch 的结果, refs, stale }；
 * 刷新不了的不拿旧记录当依据，记在 stale 里。
 */
async function fetchRefs(repo, remote, source, fetches) {
  const prefix = `refs/remotes/${remote}/`;
  const head = (await read(repo, 'symbolic-ref', '-q', `${prefix}HEAD`))?.replace(prefix, '');
  const names = [];
  for (const n of new Set([head, ...SHARED])) {
    if (n && `refs/heads/${n}` !== source && await read(repo, 'rev-parse', '--verify', '--quiet', prefix + n)) names.push(n);
  }
  const all = await refresh(fetches, repo, remote, [source, ...names.map((n) => `refs/heads/${n}`)]);
  // 其中一个在远端已经删掉时整条 fetch 会失败：逐个再试
  const each = (s) => (all.code === 0 || all.timedOut ? all : refresh(fetches, repo, remote, [s]));
  const out = { up: await each(source), refs: [], stale: [] };
  if (out.up.code !== 0) return out;
  for (const n of names) {
    const sha = (await each(`refs/heads/${n}`)).code === 0 && await read(repo, 'rev-parse', '--verify', '--quiet', prefix + n);
    if (sha) out.refs.push({ name: `${remote}/${n}`, sha }); else out.stale.push(`${remote}/${n}`);
  }
  return out;
}

const settled = (r) => Boolean(r) && !r.missing.length && !r.unsure.length;
/** 缺的和判断不了的分开写；只写这几个，不写「不在上游的提交」总数。 */
const gaps = ({ missing, unsure }, into) => [
  missing.length ? `有 ${missing.length} 个提交还没合并进${into}：${describeCommits(missing)}` : '',
  unsure.length ? `有 ${unsure.length} 个提交判断不了是否已合并进${into}：${describeCommits(unsure)}` : '',
].filter(Boolean).join('；');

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

/**
 * 调用方已持有仓库锁。同一轮检查多个待关闭任务时，同一上游只 fetch 一次。返回 null = 没有可查的。
 *   remoteMerged：内容全部进了主目录跟踪的上游（系统合并据此判断不用再合）；
 *   landed：内容全部有着落——上游、远端的 main / staging，或没有上游时的本机主目录；关闭和清理看它；
 *   blocker：还缺什么，或为什么判断不了。
 */
export async function inspectBranch({ repo, branch, base }, fetches = new Map()) {
  const tip = await read(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`);
  const head = await read(repo, 'rev-parse', '--verify', '--quiet', 'HEAD');
  if (!tip || !head) return null;
  if (base && !Number(await read(repo, 'rev-list', '--count', `${base}..${tip}`))) return null;
  const ref = await read(repo, 'symbolic-ref', '-q', 'HEAD');
  const cur = ref?.replace(/^refs\/heads\//, '') || 'HEAD';
  const info = ref && await read(repo, 'for-each-ref', '--format=%(upstream) %(upstream:short) %(upstream:remotename) %(upstream:remoteref)', ref);
  const [tracking, upstream, remote, source] = (info || '').split(' ');
  const state = { tip, head, cur, upstream, note: '' };
  const local = `主目录当前分支 ${cur}`;
  let target, others;
  if (tracking && remote && remote !== '.' && source) {
    others = await fetchRefs(repo, remote, source, fetches);
    const fetch = others.up;
    if (fetch.code === 0) target = await read(repo, 'rev-parse', '--verify', '--quiet', tracking);
    if (!target) state.note = `git fetch ${fetch.timedOut ? '超时' : '失败'}，仅按本地主目录 ${cur} 比较`;
  }

  let result = null, into = '';
  if (target) {
    const up = { name: upstream, sha: target };
    result = await findUnlanded(repo, tip, [up]);
    state.remoteMerged = settled(result);
    into = `上游 ${upstream}`;
    if (!state.remoteMerged) {
      const { refs, stale } = others;
      if (refs.length) {
        result = await findUnlanded(repo, tip, [up, ...refs]);
        into += `（${refs.map((r) => r.name).join('、')} 里也没有）`;
      }
      if (stale.length) into += `（没能刷新 ${stale.join('、')}，没算进去）`;
      if (settled(result)) state.note = `内容都已在 ${refs.map((r) => r.name).join(' 或 ')} 里，没有全部进 ${upstream}`;
    }
    if (!result) state.note = `无法比较上游 ${upstream}，仅按本地主目录 ${cur} 比较`;
  }
  // fetch 期间任务分支可能又有提交，不能按之前的快照放行关闭或清理。
  if (tracking && (await read(repo, 'rev-parse', '--verify', `refs/heads/${branch}`) !== tip
      || await read(repo, 'symbolic-ref', '-q', 'HEAD') !== ref || await read(repo, 'rev-parse', 'HEAD') !== head)) {
    return { tip, head, cur, upstream, note: state.note, changed: true, blocker: '检查期间主目录或任务分支发生变化，请重新检查' };
  }
  if (settled(result)) {
    state.landed = true;
    if (state.remoteMerged) state.note = await fastForward(repo, cur, head, upstream, target);
    return state;
  }

  const here = await findUnlanded(repo, tip, [{ name: cur, sha: head }]);
  if (!here && !result) return { ...state, unmerged: true, blocker: `读不到分支 ${branch} 和${local}的差别，判断不了是否已合并` };
  if (settled(here)) {
    if (!tracking) { state.landed = true; return state; }
    // 只在本机合并、尚未推送的任务仍须拦住。fetch 失败时沿用本机记录的上游位置。
    const old = result ? null : await read(repo, 'rev-parse', '--verify', '--quiet', tracking);
    const unpushed = result || (old && await findUnlanded(repo, tip, [{ name: upstream, sha: old }]));
    if (!settled(unpushed)) {
      state.blocker = `分支已合并，但主目录当前分支 ${cur} 还没推送到 ${upstream}${unpushed ? `：${describeCommits([...unpushed.missing, ...unpushed.unsure])}` : ''}`;
    }
    return state;
  }
  state.unmerged = true;
  state.blocker = `分支 ${branch} ${gaps(result || here, result ? into : local)}`;
  return state;
}

export function checkMerge(wt, fetches) {
  return withRepoLock(wt.repo, () => inspectBranch(wt, fetches));
}
