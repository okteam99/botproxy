// 任务的「跑完」与「关闭」：跑完后待关闭、Pin 保留；已了结的 router 可在任务结束 / 合并成功那一轮直接关；有遗留时要 owner 同意，先列清单，force 才强制关闭。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-close-')));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' });
// 假的 claude。
//   任务（stream-json）：按指令里的关键字在自己的工作目录里提交 / 留下未提交改动 / 挂住，然后给出结果。
//   router（json，只有守护进程的测试用到）：每次从队列文件里取一行作为输出，并把收到的输入记下来。
const bin = path.join(tmp, 'bin');
const routerQueue = path.join(tmp, 'router.queue');
const routerLog = path.join(tmp, 'router.log');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
if (process.argv.includes('--input-format') && process.argv.includes('--no-session-persistence')) process.exit(0); // MCP 探测
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('  --system-prompt-snapshot <on|off>'); process.exit(0); }
const val = (f) => { const i = args.indexOf(f); return i < 0 ? '' : args[i + 1]; };
// router 的调用：旧的单轮 json、单轮 stream-json、常驻进程（--input-format stream-json）三种都认
const isRouter = !args.includes('stream-json') || args.includes('--system-prompt-file');
const routerAnswer = (input) => {
  fs.appendFileSync(${JSON.stringify(routerLog)}, JSON.stringify(input) + '\\n');
  let lines = [];
  try { lines = fs.readFileSync(${JSON.stringify(routerQueue)}, 'utf8').split('\\n').filter(Boolean); } catch {}
  const next = lines.shift();
  fs.writeFileSync(${JSON.stringify(routerQueue)}, lines.join('\\n') + (lines.length ? '\\n' : ''));
  const result = next ? JSON.parse(next) : '<silent/>';
  const sid = val('--resume') || val('--session-id') || 'sid-x';
  if (args.includes('stream-json')) process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: result } } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result, session_id: sid }) + '\\n');
};
if (isRouter && val('--input-format') === 'stream-json') {
  let buf = '';
  process.stdin.on('data', (d) => { buf += d; const ls = buf.split('\\n'); buf = ls.pop(); for (const l of ls) if (l.trim()) routerAnswer(JSON.parse(l).message.content); });
  process.stdin.on('end', () => process.exit(0));
  return;
}
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  if (isRouter) return routerAnswer(input);
  if (input.includes('HANG')) return setInterval(() => {}, 1000);
  const git = (...a) => execFileSync('git', a, { stdio: 'ignore' });
  if (input.includes('DO_COMMIT')) { fs.writeFileSync('made-' + Date.now() + '.txt', 'x'); git('add', '.'); git('commit', '-qm', 'work'); }
  if (input.includes('DO_DIRTY')) fs.writeFileSync('dirty.txt', 'x');
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  setTimeout(() => {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.txt' } }] } });
    out({ type: 'result', is_error: false, result: '做完了', session_id: 's-' + Date.now() });
  }, input.includes('SLOW') ? 500 : 0);
});
`, { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const root = path.join(tmp, 'ws');
const wtRoot = path.join(tmp, 'wts');
fs.mkdirSync(root, { recursive: true });

const { parseRouterOutput } = await import('../src/parse.mjs');
const { Router, lastQuestion } = await import('../src/router.mjs');
const { Workers } = await import('../src/workers.mjs');
const { git, createWorktree } = await import('../src/worktree.mjs');
const { checkClose, closeBlockers, migrateClosed, isOpen, isCloseQuestion } = await import('../src/close.mjs');
const { buildDigest } = await import('../src/digest.mjs');
const { paths, ensureHome } = await import('../src/config.mjs');
ensureHome();

let repoSeq = 0;
function makeRepo() {
  const repo = path.join(root, `proj${++repoSeq}`);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), '1');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return repo;
}
const until = async (cond, what = '条件', ms = 15_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`等待超时：${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

const workerCfg = () => ({
  workspaceRoot: root, defaultCwd: root, worktreeRoot: wtRoot, defaultEngine: 'claude', maxConcurrent: 6, maxPerProject: 3,
  timeoutMin: 5, approvalTimeoutMin: 1, resultMaxChars: 6000, claudeArgs: [], codexArgs: [], progressMin: [], digestMin: 0, closeRemindHours: 24,
});
const cfg = () => ({ router: { tools: [], ackAfterSec: 999, timeoutSec: 30 }, worker: workerCfg(), feishu: { allowedOpenIds: ['owner'] }, autoUpdate: { enabled: false } });

/** 真的 Workers（假 claude 进程）+ Router（router 的输出按顺序从 raws 里取）。 */
function rig(raws, { tasks = {}, extra = {} } = {}) {
  const repo = makeRepo();
  const state = { data: { sessions: {}, tasks, bindings: { c1: repo }, anchors: {}, inbox: [], pendingStarts: [], lookups: {}, seq: 0, closeSince: 1, ...extra }, save() {} };
  const c = cfg();
  let router;
  const workers = new Workers(c, state, (t, r) => router.taskDone(t, r), () => {}, () => {}, () => {});
  const sent = [];
  let seq = 0;
  const send = async (chatId, text, opts = {}) => { sent.push({ text, ...opts }); return `m${++seq}`; };
  router = new Router(c, state, workers, send);
  const pins = [];
  router.pinner = async (chatId, id, on) => { pins.push(`${on ? '+' : '-'}${id}`); };
  const asked = [];
  const queue = [].concat(raws);
  router.ask = async (chatId, input) => { asked.push(input); return queue.shift() ?? '<silent/>'; };
  const idle = () => until(() => workers.running().length === 0 && router.inflight === 0, '任务跑完、router 空闲');
  const user = (text, ctx = {}) => router.enqueue('c1', `[用户消息]\n${text}`, { msgId: `u${++seq}`, senderId: 'owner', owner: true, ...ctx });
  const inThread = (id, text) => router.enqueue('c1', `[用户在任务 ${id} 的话题里说]\n${text}`, { taskId: id, kind: 'thread', msgId: `u${++seq}`, senderId: 'owner', owner: true });
  return { repo, state, workers, router, sent, pins, asked, idle, user, inThread, T: (id) => state.data.tasks[id] };
}
const TASK = (slug, body = '做事', mode = 'write') => `<reply>派了</reply><task slug="${slug}" mode="${mode}" title="标题${slug}">${body}</task>`;

// ---------- 解析 ----------
test('解析 <close>：task 必填，force 可选；只有它时不把原文当回复', () => {
  const r = parseRouterOutput('<close task="fix-a"/><close task="fix-b" force="true"/><close/>');
  assert.deepEqual(r.closes, [{ task: 'fix-a', force: false }, { task: 'fix-b', force: true }]);
  assert.equal(r.reply, '');
  assert.deepEqual(parseRouterOutput('<reply>好</reply>').closes, []);
});

test('「是否关闭」这一问不算等用户决定的事', () => {
  assert.equal(isCloseQuestion('是否关闭这个任务？'), true);
  assert.equal(isCloseQuestion('要不要关闭'), true);
  assert.equal(isCloseQuestion('这个任务可以关闭了吗？'), true);
  assert.equal(isCloseQuestion('要不要合并分支后关闭任务'), false);
  assert.equal(isCloseQuestion('要不要合并分支'), false);
  const skip = (x) => /关闭/.test(x);
  assert.equal(lastQuestion('改好了，已合并。是否关闭这个任务？', skip), '');
  assert.equal(lastQuestion('改好了。要不要合并进主目录？是否关闭这个任务？', skip), '要不要合并进主目录？');
});

// ---------- 未了结的事 ----------
test('检查项：未提交改动、未合并、已合并未推送（没有上游跳过）、waiting；查不了的跳过', async () => {
  const repo = makeRepo();
  const mk = (id) => { const w = createWorktree({ repo, rel: '', worktreeRoot: wtRoot, id }); return { id, mode: 'write', status: 'done', worktree: { repo: w.repo, path: w.path, branch: w.branch, base: w.base } }; };
  const t = mk('chk');
  assert.deepEqual(await closeBlockers(t), []); // 没有任何改动
  fs.writeFileSync(path.join(t.worktree.path, 'new.txt'), 'x');
  assert.match((await closeBlockers(t)).join('\n'), /^worktree 里有 1 个文件的改动没提交/);
  git(t.worktree.path, 'add', '.');
  git(t.worktree.path, 'commit', '-qm', 'work');
  const work = `分支 botproxy/chk 有 1 个提交还没合并进主目录当前分支 main：${git(t.worktree.path, 'rev-parse', 'HEAD').slice(0, 9)}「work」（new.txt）`;
  assert.deepEqual(await closeBlockers(t), [work]);
  t.waiting = '选哪个方案';
  assert.deepEqual(await closeBlockers(t), [work, '还有等你决定的事：选哪个方案']);
  delete t.waiting;
  // 合并进主目录当前分支；没有上游：不查推送
  git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'botproxy/chk');
  assert.deepEqual(await closeBlockers(t), []);
  // 有上游：合并了但没推送
  const bare = path.join(tmp, `remote-${repoSeq}.git`);
  git(tmp, 'init', '-q', '--bare', bare);
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'push', '-q', 'origin', 'main~1:refs/heads/main');
  git(repo, 'branch', '-q', '--set-upstream-to=origin/main');
  assert.match((await closeBlockers(t)).join('\n'), /^分支已合并，但主目录当前分支 main 还没推送到 origin\/main：[0-9a-f]{9}「work」（new\.txt）$/);
  git(repo, 'push', '-q', 'origin', 'main');
  assert.deepEqual(await closeBlockers(t), []);
  // 推送之后主目录又有了别的没推送的提交：与这个任务无关，不算
  fs.writeFileSync(path.join(repo, 'other.txt'), 'x');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'other');
  assert.deepEqual(await closeBlockers(t), []);

  // 只读任务不查 git；worktree 和分支都没了、仓库目录不存在：跳过，不报错
  assert.deepEqual(await closeBlockers({ ...mk('ro'), mode: 'read' }), []);
  const gone = mk('gone');
  fs.writeFileSync(path.join(gone.worktree.path, 'x.txt'), 'x');
  fs.rmSync(gone.worktree.path, { recursive: true, force: true });
  git(repo, 'worktree', 'prune');
  git(repo, 'branch', '-D', 'botproxy/gone');
  assert.deepEqual(await closeBlockers(gone), []);
  assert.deepEqual(await closeBlockers({ mode: 'write', worktree: { repo: '/nonexistent/repo', path: '/nonexistent/wt', branch: 'botproxy/x', base: 'abc' }, waiting: '问题' }), ['还有等你决定的事：问题']);
  assert.deepEqual(await closeBlockers({ mode: 'write' }), []); // 不在 git 仓库里的任务
});

// 模拟 MR 在另一份 clone 合入 staging。本机 main 跟踪 origin/staging，任务分支另有自己的上游。
function remoteTask() {
  const r = rig([]);
  const { repo } = r;
  const bare = path.join(tmp, `mr-${repoSeq}.git`);
  const other = path.join(tmp, `other-${repoSeq}`);
  git(tmp, 'init', '-q', '--bare', '-b', 'staging', bare);
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'push', '-qu', 'origin', 'main:staging');
  const wt = createWorktree({ repo, worktreeRoot: wtRoot, id: 'fix' });
  const task = r.state.data.tasks.fix = { id: 'fix', title: '修复', mode: 'write', status: 'done', chatId: 'c1', worktree: wt, startedAt: 1, endedAt: 2 };
  const commit = (dir, file) => {
    fs.writeFileSync(path.join(dir, file), file);
    git(dir, 'add', file);
    git(dir, 'commit', '-qm', file);
    return git(dir, 'rev-parse', 'HEAD');
  };
  const first = commit(wt.path, 'one.txt');
  const tip = commit(wt.path, 'two.txt');
  git(wt.path, 'push', '-qu', 'origin', wt.branch);
  git(tmp, 'clone', '-q', bare, other);
  commit(other, 'unrelated.txt');
  const publish = () => {
    git(other, 'push', '-q', 'origin', 'staging');
    return git(other, 'rev-parse', 'HEAD');
  };
  const merge = () => {
    git(other, 'merge', '--no-ff', '-qm', 'MR', `origin/${wt.branch}`);
    return publish();
  };
  return { ...r, other, wt, task, commit, first, tip, publish, merge };
}

test('MR 合入后本机落后：刷新主目录上游、快进，[工作区]、[待关闭]、任务状态和 close 都认已合入', async () => {
  const { repo, wt, merge, workers, task, router, asked } = remoteTask();
  const target = merge();
  assert.equal(git(repo, 'rev-parse', 'origin/staging'), wt.base);
  const note = await workers.worktreeNote(task);
  assert.match(note, /2 个新提交.*已合入上游 origin\/staging.*已快进/);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), target);
  assert.equal(git(repo, 'rev-parse', 'origin/staging'), target);
  await router.taskDone(task, note);
  assert.match(asked[0], /\[待关闭\].*未了结的事：没有。/);
  assert.match(asked[0], /done·待关闭（未了结：没有）/);
  assert.doesNotMatch(asked[0], /还没合并|还没有合并|还没推送/);
  assert.equal((await workers.closeTask(task.id, 'c1', { onlyClean: true })).closed, true);
  assert.equal(fs.existsSync(wt.path), false);
  assert.equal(task.worktreeRemoved, true);
  assert.ok(git(repo, 'branch', '--list', wt.branch));
});

test('多提交 squash 前后有其他提交：cherry 仍全为 +，检查整条分支后允许关闭', async () => {
  const { repo, other, publish, wt, workers, task, commit, tip } = remoteTask();
  git(other, 'merge', '--squash', `origin/${wt.branch}`);
  git(other, 'commit', '-qm', 'squash MR');
  const target = commit(other, 'later.txt');
  publish();
  const r = await workers.closeTask(task.id, 'c1');
  assert.equal(r.closed, true, r.message);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), target);
  assert.equal(git(repo, 'cherry', 'origin/staging', tip).match(/^\+/gm).length, 2);
});

test('squash 后上游又修改相同行，仍能从历史补丁认出这次合入', async () => {
  const { repo, other, publish, wt, task } = remoteTask();
  git(other, 'merge', '--squash', `origin/${wt.branch}`);
  git(other, 'commit', '-qm', 'squash MR');
  fs.writeFileSync(path.join(other, 'one.txt'), 'follow-up');
  git(other, 'commit', '-qam', 'follow-up');
  const target = publish();
  assert.deepEqual((await checkClose(task)).blockers, []);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), target);
});

test('主目录有独有提交时不快进，不会因无关提交未推送而拦 close，也不会重复合并或推送', async () => {
  const { repo, merge, commit, wt, workers, task } = remoteTask();
  const local = commit(repo, 'local.txt');
  const target = merge();
  const { mergeBranch } = await import('../src/merge.mjs');
  const result = await mergeBranch({ repo, branch: wt.branch, push: true });
  assert.equal(result.status, 'already');
  assert.equal(result.pushed, false);
  assert.match(result.text, /上游 origin\/staging[\s\S]*未快进.*本地有独有提交/);
  const r = await workers.closeTask(task.id, 'c1');
  assert.equal(r.closed, true);
  assert.match(r.message, /未快进.*本地有独有提交/);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), local);
  assert.equal(git(repo, 'rev-parse', 'origin/staging'), target);
});

test('主目录有未跟踪文件时不快进，任务 worktree 自己的未提交改动仍拦 close', async () => {
  const { repo, wt, task, merge, workers } = remoteTask();
  merge();
  git(repo, 'config', 'status.showUntrackedFiles', 'no');
  fs.writeFileSync(path.join(repo, 'local'), 'local');
  fs.writeFileSync(path.join(wt.path, 'wip'), 'wip');
  const r = await workers.closeTask(task.id, 'c1');
  assert.equal(r.closed, false);
  assert.equal(r.blockers.length, 1);
  assert.match(r.blockers[0], /worktree 里有 1 个文件/);
  assert.match(r.message, /未快进.*未提交改动/);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), wt.base);
  assert.equal(fs.readFileSync(path.join(wt.path, 'wip'), 'utf8'), 'wip');
});

test('只推送任务分支不算合入，逐条 cherry-pick 时只报剩余提交', async () => {
  const { repo, wt, task, other, first, tip, publish } = remoteTask();
  assert.match((await checkClose(task)).blockers[0], /2 个提交还没合并进上游 origin\/staging/);
  git(other, 'cherry-pick', first);
  publish();
  assert.match((await checkClose(task)).blockers[0], /1 个提交还没合并进上游 origin\/staging/);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), wt.base);
  git(other, 'cherry-pick', tip);
  const target = publish();
  assert.deepEqual((await checkClose(task)).blockers, []);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), target);
});

test('/clean 不把任务自己的远端跟踪分支当成合入依据，强制关闭后也保留未合入的分支', async () => {
  const { repo, wt, workers, task, tip } = remoteTask();
  assert.match(await workers.cleanWorktree(task.id, 'c1'), /还没合并进上游 origin\/staging/);
  assert.equal(fs.existsSync(wt.path), true);
  assert.match(await workers.cleanWorktree(task.id, 'c1', { force: true }), /worktree 已移除，分支 botproxy\/fix 保留/);
  assert.equal(git(repo, 'rev-parse', wt.branch), tip);
});

test('/clean 能识别 squash，主目录有未提交修改时保持原样', async () => {
  const { repo, other, wt, publish, workers, task } = remoteTask();
  git(other, 'merge', '--squash', `origin/${wt.branch}`);
  git(other, 'commit', '-qm', 'squash MR');
  publish();
  fs.writeFileSync(path.join(repo, 'a.txt'), 'local');
  const message = await workers.cleanWorktree(task.id, 'c1');
  assert.match(message, /任务已关闭；worktree 已移除[\s\S]*未快进.*未提交改动/);
  assert.doesNotMatch(message, /没合并/);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), wt.base);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'local');
});

test('fetch 失败回退本地比较，提示原因，不按过期的远端引用快进', async () => {
  const { repo, wt, task, merge, workers, router } = remoteTask();
  merge();
  git(repo, 'fetch', '-q', 'origin');
  git(repo, 'remote', 'set-url', 'origin', path.join(tmp, 'missing.git'));
  const r = await workers.closeTask(task.id, 'c1');
  assert.equal(r.closed, false);
  assert.match(r.blockers[0], /2 个提交还没合并进主目录当前分支 main/);
  for (const s of [r.message, await workers.worktreeNote(task), await router.statusBlock('c1')]) {
    assert.match(s, /fetch 失败.*本地.*比较/);
  }
  assert.equal(git(repo, 'rev-parse', 'HEAD'), wt.base);
});

// ---------- 跑完 ≠ 关闭 ----------
test('任务跑完后 Pin 不取消、进入待关闭；查询结果、概况、提问人等轮次里的 <close> 丢弃；关闭后才取消 Pin', async () => {
  const { router, state, sent, pins, asked, idle, inThread, T } = rig([
    TASK('t-a'),
    '<reply>做完了，还要你看一眼。</reply>',
    '<close task="t-a"/>', // 提问人
    '<close task="t-a"/>', // 查询结果
    '<close task="t-a"/>', // 概况检查
    '<close task="t-a"/>', // 没有 owner 标记的输入（比如从别处转进来的需求）
    '<close task="t-a"/>', // owner 在话题里说「关闭」
  ]);
  await router.enqueue('c1', '[用户消息]\n做 A', { msgId: 'u1', senderId: 'owner', owner: true });
  await idle();
  const t = T('t-a');
  const anchor = t.anchor;
  assert.equal(t.status, 'done');
  assert.equal(isOpen(t), true);
  assert.equal(t.waiting, undefined); // 「是否关闭」不记成等用户决定的事
  assert.deepEqual(pins, [`+${anchor}`]); // 跑完了，Pin 还在
  assert.match(asked[1], /^\[任务结束 id=t-a 状态=done/);
  assert.match(asked[1], /\[待关闭\] 这个任务还没有关闭[\s\S]*未了结的事：没有。没有要合并的改动、也没有要 owner 拍板的遗留，就在这一轮直接 <close>；[\s\S]*遗留要他拍板时把那件事连同建议放进待决定清单（不问「是否关闭」）/);

  await router.enqueue('c1', '[提问人 小王说]\n关了吧', { msgId: 'u2', senderId: 'g1', guest: true });
  assert.match(asked[2], /- t-a \[done·待关闭（未了结：没有）\]/); // 【任务状态】里标明待关闭
  await router.enqueue('c1', '[查询结果 id=Q1 状态=done]\n…', { kind: 'lookup', msgId: 'u1', senderId: 'owner' });
  await router.enqueue('c1', '[概况检查]', { kind: 'digest' });
  await router.enqueue('c1', '[用户消息]\n转来的需求', { senderId: 'owner' });
  assert.equal(isOpen(T('t-a')), true);
  assert.deepEqual(pins, [`+${anchor}`]);

  await inThread('t-a', '关闭');
  assert.ok(t.closedAt);
  assert.equal(t.closedBy, 'user');
  assert.deepEqual(pins, [`+${anchor}`, `-${anchor}`]);
  assert.deepEqual(sent.at(-1), { text: '✓ 已关闭 t-a「标题t-a」。', replyTo: anchor });
  // 关闭之后【任务状态】里标成已关闭
  await router.enqueue('c1', '[用户消息]\n在吗', { senderId: 'owner', owner: true });
  assert.match(asked.at(-1), /- t-a \[done·已关闭\]/);
  assert.deepEqual(state.data.inbox, []);
});

test('有未合并分支 / 未提交改动 / waiting 时拒绝关闭并列出清单；用户再次确认（force）后关闭', async () => {
  const { sent, pins, asked, idle, user, T, state } = rig([
    TASK('t-b', 'DO_COMMIT DO_DIRTY'),
    '<reply>改好了，在分支上。</reply><waiting task="t-b">要不要合并分支</waiting><waiting task="t-b">是否关闭这个任务？</waiting>',
    '<close task="t-b"/>',
    '<reply>还是先别关</reply>',
    '<close task="t-b" force="true"/>',
  ]);
  await user('做 B');
  await idle();
  const t = T('t-b');
  assert.equal(t.waiting, '要不要合并分支');
  assert.match(asked[1], /未了结的事：worktree 里有 1 个文件的改动没提交[^\n]*；分支 botproxy\/t-b 有 1 个提交还没合并进主目录当前分支 main：[0-9a-f]{9}「work」（made-\d+\.txt）。/);
  await user('把 t-b 关了');
  assert.equal(isOpen(t), true);
  assert.ok(t.closeRefusedAt);
  const refusal = sent.find((m) => /先不关闭/.test(m.text) && m.quote);
  assert.match(refusal.text, /^t-b「标题t-b」 还有没了结的事，先不关闭：\n· worktree 里有 1 个文件的改动没提交[^\n]*\n· 分支 botproxy\/t-b 有 1 个提交还没合并进主目录当前分支 main：[^\n]*\n· 还有等你决定的事：要不要合并分支\n仍要关闭吗？回复「仍然关闭」，或发 \/close t-b force。$/);
  // 清单也抄到话题里；主聊天流那条记成这个任务的通知，用户回复它或点表情能对上
  assert.ok(sent.some((m) => m.replyTo === t.anchor && /先不关闭/.test(m.text)));
  assert.ok(Object.values(state.data.notices).includes('t-b'));
  assert.deepEqual(pins, [`+${t.anchor}`]);
  await user('那先不关');
  assert.match(asked.at(-1), /- t-b \[done·待关闭（未了结：[^\n]*上次关闭被拦下[^\n]*force="true"）\]/);
  await user('仍然关闭');
  assert.ok(t.closedAt);
  assert.equal(t.closedWith.length, 3);
  assert.equal(t.waiting, undefined);
  assert.match(sent.find((m) => /已关闭/.test(m.text)).text, /^✓ 已关闭 t-b「标题t-b」。\n（按你的要求强制关闭，留下：[\s\S]*\nworktree 还在，不需要了可以发 \/clean t-b。$/);
  assert.deepEqual(pins, [`+${t.anchor}`, `-${t.anchor}`]);
  assert.ok(fs.existsSync(t.worktree.path)); // 关闭不动 worktree
});

test('router 第一次就带 force：不算数，照样先给清单', async () => {
  const { idle, user, T, sent } = rig([TASK('t-c', 'DO_COMMIT'), '<reply>改好了</reply>', '<close task="t-c" force="true"/>', '<close task="t-c" force="true"/>']);
  await user('做 C');
  await idle();
  await user('关掉 t-c');
  assert.equal(isOpen(T('t-c')), true);
  assert.ok(sent.some((m) => /先不关闭/.test(m.text)));
  await user('仍然关闭');
  assert.ok(T('t-c').closedAt);
});

// ---------- router 自己关已了结的任务 ----------
test('任务结束那一轮：没有遗留时 router 直接关闭这个任务；同一轮里关别的任务丢弃', async () => {
  const { pins, idle, user, T, sent } = rig([
    TASK('t-o'), '<reply>做完了</reply>', // 先留一个待关闭的别的任务
    TASK('t-d'), '<reply>查过了，不用改。</reply><close task="t-d"/><close task="t-o"/>',
  ]);
  await user('做 O');
  await idle();
  await user('做 D');
  await idle();
  const t = T('t-d');
  assert.ok(t.closedAt);
  assert.equal(t.closedBy, 'router');
  assert.ok(pins.includes(`-${t.anchor}`));
  assert.ok(sent.some((m) => m.replyTo === t.anchor && /\n✓ 已关闭 t-d「标题t-d」。/.test(m.text))); // 关闭结果跟在转述后面进话题
  assert.equal(isOpen(T('t-o')), true); // 只能关刚结束的这个任务
});

test('任务结束那一轮：有未合并提交、或这一轮标了等用户决定的事时不关，不发清单、不记被拦下，force 也不算数', async () => {
  const { idle, user, T, sent } = rig([
    TASK('t-e', 'DO_COMMIT'), '<reply>改好了</reply><close task="t-e"/><close task="t-e" force="true"/>',
    TASK('t-g'), '<reply>有两个方案。</reply><waiting task="t-g">选哪个方案</waiting><close task="t-g"/>',
    TASK('t-q'), '<reply>做完了。要不要顺手把文档也改了？</reply><close task="t-q"/>',
  ]);
  for (const s of ['E', 'G', 'Q']) { await user(`做 ${s}`); await idle(); }
  for (const id of ['t-e', 't-g', 't-q']) {
    assert.equal(isOpen(T(id)), true, id);
    assert.equal(T(id).closeRefusedAt, undefined, id);
  }
  assert.ok(!sent.some((m) => /先不关闭|已关闭/.test(m.text)));
});

test('合并成功的那一轮：router 直接关闭刚合并的任务；合并没成功时 <close> 丢弃', async () => {
  const { router, idle, user, T, pins } = rig([
    TASK('t-m', 'DO_COMMIT'), '<reply>改好了</reply><merge task="t-m"/>',
    '<reply>合并好了。</reply><close task="t-m"/>',
    TASK('t-n', 'DO_COMMIT'), '<reply>改好了</reply><merge task="t-n"/>',
    '<reply>合并有冲突。</reply><close task="t-n"/>',
  ]);
  await user('做 M');
  await idle();
  await until(() => T('t-m').merged && !router.merging.size, '合并完成');
  await idle();
  const t = T('t-m');
  assert.ok(t.closedAt, '合并成功后关闭');
  assert.equal(t.closedBy, 'router');
  assert.ok(pins.includes(`-${t.anchor}`));

  router.mergeBranch = async () => ({ status: 'conflict', pushed: false, text: '有冲突，已撤销' });
  await user('做 N');
  await idle();
  await until(() => !router.merging.size, '合并结束');
  await idle();
  assert.equal(isOpen(T('t-n')), true);
  assert.equal(T('t-n').closeRefusedAt, undefined);
});

test('任务结束那一轮：回复末尾待决定清单里写着别的任务号、请求号的问题不记到这个任务上，不挡住它关闭', async () => {
  const { idle, user, T } = rig([
    TASK('t-o2', 'DO_COMMIT'), '<reply>改好了</reply>',
    TASK('t-l'), '<reply>查过了，不用改。\n待你决定：\n1. t-o2 的分支要不要合并？建议合并。\n2. r3：要推送到 origin，同意吗？建议同意。</reply><close task="t-l"/>',
    TASK('t-l2'), '<reply>做完了。\n待你决定：\n1. 要不要把文档也改了？建议改。\n2. t-o2 的分支要不要合并？建议合并。</reply><close task="t-l2"/>',
  ]);
  for (const s of ['O2', 'L', 'L2']) { await user(`做 ${s}`); await idle(); }
  assert.equal(T('t-l').waiting, undefined);
  assert.equal(T('t-l').closedBy, 'router');
  // 清单里没写任务号的那一项算在问这个任务：记成等用户决定，挡住关闭
  assert.match(T('t-l2').waiting, /要不要把文档也改了？/);
  assert.equal(isOpen(T('t-l2')), true);
});

test('router 自关：没正常完成、也没遗留的任务在它结束那一轮能关；要求推送却没推上去的合并、续接后迟到的事件都不关', async () => {
  const { router, idle, user, T, repo } = rig([
    TASK('t-f'), '<reply>做完了</reply>',
    '<reply>失败了，不用再做。</reply><close task="t-f"/>', // 状态不是 done 的任务结束轮：关不关由 router 判断
    TASK('t-p', 'DO_COMMIT'), '<reply>改好了</reply><merge task="t-p" push="true"/>',
    '<reply>合并了，没推上去。</reply><close task="t-p"/>',
    TASK('s-x'), '<reply>做完了</reply>',
    '<reply>接着做</reply><task resume="s-x" title="继续">接着</task>', '<reply>又做完了</reply>',
    '<close task="s-x"/>', // s-x 的任务结束事件迟到：s-x 已经被续接成 s-x-2
  ]);
  await user('做 F'); await idle();
  T('t-f').status = 'failed';
  await router.enqueue('c1', '[任务结束 id=t-f 状态=failed]\n出错了', { taskId: 't-f', kind: 'done' });
  assert.equal(T('t-f').closedBy, 'router');

  router.mergeBranch = async ({ branch }) => { git(repo, 'merge', '-q', '--ff-only', branch); return { status: 'merged', pushed: false, target: 'main', text: '没有上游，没推送' }; };
  await user('做 P'); await idle();
  await until(() => T('t-p').merged && !router.merging.size, '合并完成');
  await idle();
  assert.equal(isOpen(T('t-p')), true);

  await user('做 X'); await idle();
  await user('s-x 接着做'); await idle();
  assert.equal(T('s-x').closedBy, 'resumed');
  await router.enqueue('c1', '[任务结束 id=s-x 状态=done]\n做完了', { taskId: 's-x', kind: 'done' });
  assert.equal(isOpen(T('s-x-2')), true);
});

test('表情触发的强制关闭只认点在这个任务的消息上的', async () => {
  const { router, idle, user, T } = rig([
    TASK('t-r', 'DO_COMMIT'), '<reply>改好了</reply>',
    '<close task="t-r"/>', // owner 要关：清单拦下
    '<close task="t-r" force="true"/>', // 表情点在别的任务的消息上
    '<close task="t-r" force="true"/>', // 表情点在 t-r 的清单上
  ]);
  await user('做 R'); await idle();
  await user('关掉 t-r');
  assert.ok(T('t-r').closeRefusedAt);
  const react = (taskId, msgId) => router.enqueue('c1', '[用户消息]\n（点了表情 OK，表示同意 / 可以）', { senderId: 'owner', owner: true, msgId, reaction: { emoji: 'OK', msgId, taskId } });
  await react('t-other', 'u90');
  assert.equal(isOpen(T('t-r')), true);
  await react('t-r', 'u91');
  assert.ok(T('t-r').closedAt);
});

test('owner 说话的一轮：已了结的任务直接关；有遗留时照旧发清单拦下', async () => {
  const { idle, user, T, sent } = rig([
    TASK('t-h'), '<reply>做完了</reply>',
    TASK('t-i', 'DO_COMMIT'), '<reply>改好了</reply>',
    '<reply>好</reply><close task="t-h"/><close task="t-i"/>',
  ]);
  await user('做 H'); await idle();
  await user('做 I'); await idle();
  await user('看看还有什么');
  assert.equal(T('t-h').closedBy, 'user');
  assert.equal(isOpen(T('t-i')), true);
  assert.ok(T('t-i').closeRefusedAt);
  assert.ok(sent.some((m) => /^t-i「标题t-i」 还有没了结的事，先不关闭/.test(m.text)));
});

test('空的 <waiting>：owner 亲口说话的一轮里清掉等他决定的事，之后能关；事件轮、转交、点在别处的表情都不算数', async () => {
  const { router, idle, user, T } = rig([
    TASK('t-w'), '<reply>做完了。\n待你决定：\n1. 要不要另开任务修 Y（建议不修）</reply><waiting task="t-w">要不要另开任务修 Y</waiting>',
    '<reply>还在等</reply><waiting task="t-w"></waiting><close task="t-w"/>', // 进度检查这类事件轮
    '<reply>好</reply><waiting task="t-w"></waiting>', // 转交过来的需求
    '<reply>好</reply><waiting task="t-w"></waiting>', // 表情点在任务概况（不是这个任务的消息）上
    '<reply>好，不修了</reply><waiting task="t-w"></waiting><close task="t-w"/>', // owner 在主聊天流回「1 不修」
  ]);
  await user('做 W'); await idle();
  assert.equal(T('t-w').waiting, '要不要另开任务修 Y');
  await router.enqueue('c1', '[进度检查 t-w]', { taskId: 't-w', kind: 'progress' });
  await user('转来的：1 不修', { relay: true });
  await user('（点了表情 OK）', { reaction: { emoji: 'OK', msgId: 'm-digest' } });
  assert.equal(T('t-w').waiting, '要不要另开任务修 Y');
  assert.equal(isOpen(T('t-w')), true);
  await user('1 不修');
  assert.equal(T('t-w').waiting, undefined);
  assert.equal(T('t-w').closedBy, 'user');
});

test('router 每轮输入带上最近一次任务概况的编号和建议；之后又发过别的编号清单时注明；太旧的不带', async () => {
  const now = Date.now();
  const items = [{ n: 1, id: 't-a', req: 'r3', what: '要执行 git push', suggest: '同意，按规则上线' }, { n: 2, id: 't-b', what: '要不要合并', suggest: '' }];
  const { asked, user, state } = rig(['<reply>好</reply>', '<reply>好</reply>', '<reply>好</reply>'], { extra: { digests: { c1: { posted: now - 120_000, items } } } });
  await user('1 同意 2 按建议');
  assert.match(asked.at(-1), /\n\n【最近一次任务概况的编号】（2 分钟前由系统发在主聊天流里；已经答复或了结的项以【任务状态】【待确认】为准）\n1\. t-a 请求 r3：要执行 git push；建议：同意，按规则上线\n2\. t-b：要不要合并；建议：（没给）\n/);
  state.data.digests.c1.listAt = now - 60_000; // 守护进程记下：概况之后 bot 又发过编号清单
  await user('1 同意');
  assert.match(asked.at(-1), /2 分钟前由系统发在主聊天流里；之后主聊天流里又发过别的编号清单；/);
  state.data.digests.c1.posted = now - 25 * 3600_000;
  await user('还有吗');
  assert.doesNotMatch(asked.at(-1), /最近一次任务概况/);
});

test('系统提示词带上默认策略：回复要短、待决定清单、表情算同意、合并后清理 worktree、只在必要时找 owner、已了结的任务直接关', async () => {
  const { router } = rig([]);
  const { args } = await router.launchSpec('c1');
  const sys = fs.readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8');
  for (const re of [
    /回复要短[\s\S]*只说结论和需要 owner 决定的事[\s\S]*他问了再展开/,
    /每次给 owner 的 <reply> 末尾都附一份「待你决定」清单，按 1\. 2\. 3\. 编号，每项一句话写明决定什么[^。]*和你的建议，直到他答复为止。和【你上次完整列出的待决定清单】比没有变化时只写一行，编号沿用/,
    /先查清再开口[^\n]*不说没核实的推测，也不先问[^\n]*合并成一次问/,
    /有条件授权：[^\n]*<grant task="任务号" action="close">[^\n]*逐字抄/,
    /「1 同意 2 按建议」[\s\S]*【最近一次任务概况的编号】/,
    /<waiting task="任务号"><\/waiting>（内容留空），表示这件事已有答复/,
    /在需要他拍板的那条消息本身[\s\S]*同意类表情[\s\S]*算他本人明确同意[\s\S]*点在其他消息或旧通知上的不算/,
    /推送成功后，系统自动清理这个任务的 worktree（分支保留），不用问 owner/,
    /会丢失数据且无法恢复的删除（如带 --force 删有改动的 worktree）[\s\S]*读真正的密钥文件，以及核实不了、拿不准的/,
    /关不关由你判断，不问 owner「是否关闭」/,
    /又没有要 owner 拍板的遗留时，直接输出 <close task="任务号"\/>，不问也不解释/,
    /遗留确实要 owner 拍板[\s\S]*先不关：把那件事本身连同建议放进待决定清单，问的是那件事，不是「是否关闭」/,
    /force 只在 owner 说话的一轮、且这个任务被拦下过时有效/,
  ]) assert.match(sys, re);
  // 旧的、与默认策略矛盾的条文已经删掉
  for (const re of [/你不许自己关闭任务/, /没有遗留时也问一句/, /回复尽量短/, /「是否关闭」放进待决定清单/, /问是否关闭的消息/, /状态是 done 的这个任务/]) assert.doesNotMatch(sys, re);
  // 关掉合并后清理 worktree 的开关：提示词里不再说系统会清理
  router.cfg.router.merge = { cleanWorktree: false };
  const off = await router.launchSpec('c1');
  assert.doesNotMatch(fs.readFileSync(off.args[off.args.indexOf('--system-prompt-file') + 1], 'utf8'), /自动清理这个任务的 worktree/);
});

test('旧做法（digestDirect = false）：不问「是否关闭」；概况检查那一轮 router 能关它提到的、已了结的任务', async () => {
  const { router, idle, user, T } = rig([
    TASK('l-a'), '<reply>做完了</reply>',
    TASK('l-b', 'DO_COMMIT'), '<reply>改好了</reply>',
    TASK('l-c'), '<reply>做完了</reply>',
    '<reply>l-b 的分支还没合并：1. 要不要合并 建议：合并</reply><close task="l-a"/><close task="l-b"/><close task="l-c"/>',
  ]);
  router.cfg.worker.digestDirect = false;
  const { args } = await router.launchSpec('c1');
  const sys = fs.readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8');
  assert.doesNotMatch(sys, /是关闭，还是还有事要接着做/);
  assert.match(sys, /「\[概况检查\]」里提到有任务结束很久还没关闭时，照上面自己判断[\s\S]*不问「是否关闭」/);
  assert.match(sys, /提到结束太久的任务的「\[概况检查\]」那一轮/);
  for (const s of ['A', 'B', 'C']) { await user(`做 ${s}`); await idle(); }
  await router.digestCheck('c1', '（情况）', '有任务结束超过 24 小时还没关闭：l-a、l-b。', ['l-a', 'l-b']);
  await idle();
  assert.equal(T('l-a').closedBy, 'router'); // 提到的、已了结的：关
  assert.ok(isOpen(T('l-b')) && !T('l-b').closeRefusedAt); // 有没合并的提交：不关、不记被拦下
  assert.ok(isOpen(T('l-c'))); // 没提到的：不能关
  // 观察员只是觉得该说一下、没提到要关的任务：<close> 一律丢弃
  router.ask = async () => '<reply>概况</reply><close task="l-c"/>';
  await router.digestCheck('c1', '（情况）', '有新进展');
  await idle();
  assert.ok(isOpen(T('l-c')));
});

// ---------- 自动关闭 ----------
test('只读任务：转述后自动关闭；还有事等用户决定时，等他回复后关闭', async () => {
  const a = rig([TASK('r-a', '看看', 'read'), '<reply>查到了：是 X。</reply>']);
  await a.user('查 A');
  await a.idle();
  assert.match(a.asked[1], /\[关闭\] 只读任务，你转述完会自动关闭/);
  assert.equal(a.T('r-a').closedBy, 'auto');
  assert.deepEqual(a.pins, [`+${a.T('r-a').anchor}`, `-${a.T('r-a').anchor}`]);

  const b = rig([TASK('r-b', '看看', 'read'), '<reply>查到了两种做法。选哪一种？</reply>', '<reply>好，那就第一种。</reply>']);
  await b.user('查 B');
  await b.idle();
  const t = b.T('r-b');
  assert.equal(t.waiting, '选哪一种？');
  assert.equal(isOpen(t), true);
  assert.deepEqual(b.pins, [`+${t.anchor}`]);
  delete t.waiting; // 用户在话题里回复时，守护进程先清掉 waiting
  await b.inThread('r-b', '第一种');
  assert.equal(t.closedBy, 'auto');
  assert.deepEqual(b.pins, [`+${t.anchor}`, `-${t.anchor}`]);
});

test('用户取消的任务直接关闭，不用确认', async () => {
  const { workers, pins, asked, idle, user, T } = rig([TASK('c-a', 'HANG'), '<reply>已取消</reply>']);
  await user('做 A');
  const t = T('c-a');
  assert.equal(t.status, 'running');
  assert.equal(workers.cancel('c-a', 'c1'), true);
  await idle();
  assert.equal(t.status, 'cancelled');
  assert.equal(t.closedBy, 'auto');
  assert.match(asked[1], /状态=cancelled[\s\S]*\[关闭\] 这个任务是用户取消的，已经自动关闭/);
  assert.deepEqual(pins, [`+${t.anchor}`, `-${t.anchor}`]);
});

// ---------- 续接 ----------
test('续接待关闭 / 已关闭的任务：回到进行中，照常 Pin；关闭以最新的一次为准', async () => {
  const { workers, pins, sent, idle, user, inThread, T } = rig([
    TASK('s-a', 'DO_COMMIT'), '<reply>改好了</reply>',
    '<reply>接着改</reply><task resume="s-a" title="继续">SLOW</task>',
  ]);
  await user('做 A');
  await idle();
  const first = T('s-a');
  const anchor = first.anchor;
  assert.equal(isOpen(first), true);
  await inThread('s-a', '再改一下');
  const second = T('s-a-2');
  assert.equal(second.status, 'running');
  assert.equal(second.anchor, anchor);
  assert.equal(second.closedAt, undefined);
  assert.equal(first.closedBy, 'resumed'); // 原来那次由续接接手，不再单独等关闭
  assert.deepEqual(pins, [`+${anchor}`, `+${anchor}`]); // 没有取消过，续接时照常 Pin
  // 还在跑：不能关
  assert.match((await workers.closeTask('s-a', 'c1')).message, /s-a-2 还在运行/);
  await idle();
  assert.equal(second.status, 'done');
  assert.equal(isOpen(second), true);
  assert.deepEqual(pins, [`+${anchor}`, `+${anchor}`]);
  // 关 s-a 实际关的是 s-a-2；有没合并的提交要 force
  assert.match((await workers.closeTask('s-a', 'c1')).message, /^s-a-2「继续」 还有没了结的事/);
  assert.equal((await workers.closeTask('s-a', 'c1', { force: true })).closed, true);
  assert.deepEqual(pins, [`+${anchor}`, `+${anchor}`, `-${anchor}`]);
  assert.match((await workers.closeTask('s-a-2', 'c1')).message, /已经关闭/);

  // 已关闭的任务再续接：新的一次回到进行中，重新 Pin
  const third = workers.start({ chatId: 'c1', prompt: '做事', resume: 's-a-2', title: '再继续' });
  assert.equal(third.id, 's-a-3');
  assert.equal(third.status, 'running');
  await idle();
  assert.equal(isOpen(third), true);
  assert.equal(T('s-a-2').closedBy, 'user'); // 已经关闭的记录不改
  assert.ok(sent.length > 0);
});

// ---------- 旧数据 ----------
test('升级前已经结束的任务一律视为已关闭；升级时还在跑的记为 lost：write 待关闭，只读直接关闭', () => {
  const tasks = {
    old1: { id: 'old1', chatId: 'c1', status: 'done', mode: 'write', endedAt: 111 },
    old2: { id: 'old2', chatId: 'c1', status: 'failed', mode: 'write', endedAt: 222, waiting: '要不要合并' },
    old3: { id: 'old3', chatId: 'c1', status: 'lost', mode: 'write' },
    run1: { id: 'run1', chatId: 'c1', status: 'running', mode: 'write', anchor: 'a1' },
    run2: { id: 'run2', chatId: 'c1', status: 'running', mode: 'read', anchor: 'a2' },
  };
  const state = { data: { tasks, bindings: {}, seq: 0 }, save() {} };
  const w = new Workers(cfg(), state, () => {}, () => {}, () => {}, () => {});
  assert.ok(state.data.closeSince);
  assert.deepEqual([tasks.old1.closedAt, tasks.old1.closedBy], [111, 'legacy']);
  assert.deepEqual([tasks.old2.closedAt, tasks.old2.closedBy], [222, 'legacy']);
  assert.equal(tasks.old3.closedBy, 'legacy');
  assert.deepEqual([tasks.run1.status, isOpen(tasks.run1)], ['lost', true]);
  assert.deepEqual([tasks.run2.status, tasks.run2.closedBy], ['lost', 'auto']);
  assert.deepEqual(w.closedAtStart.map((t) => t.id), ['run2']);
  assert.deepEqual(w.recent('c1').filter(isOpen).map((t) => t.id), ['run1']);
  // 只迁移一次：之后结束的任务不会被当成旧数据
  tasks.new1 = { id: 'new1', chatId: 'c1', status: 'done', mode: 'write', endedAt: Date.now() };
  new Workers(cfg(), state, () => {}, () => {}, () => {}, () => {});
  assert.equal(isOpen(tasks.new1), true);
  assert.equal(migrateClosed(state), 0);
  // 很早以前跑完但还没关闭的任务不会被最近的任务挤出【任务状态】
  for (let i = 0; i < 12; i++) tasks[`z${i}`] = { id: `z${i}`, chatId: 'c1', status: 'done', closedAt: 1 };
  const ids = w.recent('c1').map((t) => t.id);
  assert.ok(ids.includes('run1') && ids.includes('new1') && !ids.includes('old1'));
  assert.equal(tasks.old2.waiting, undefined); // 视为已关闭的旧任务不再挂着等用户决定的事
});

test('启动时清掉已关闭 / 已取消任务残留的 waiting；没关闭的照旧', () => {
  const old = ['add-lookup-agent', 'speed-up-router', 'fix-reaction-approval', 'supercli-pr-staging', 'sandbox-backup-url-check', 'cute-boss-logo-3'];
  const tasks = Object.fromEntries(old.map((id, i) => [id, { id, chatId: 'c1', status: i % 2 ? 'failed' : 'done', mode: 'write', endedAt: 100, closedAt: 200, closedBy: i % 3 ? 'router' : 'user', waiting: `是否接着做「${id}」` }]));
  Object.assign(tasks, {
    open: { id: 'open', chatId: 'c1', status: 'done', mode: 'write', endedAt: Date.now(), waiting: '选哪个方案' },
    cancel: { id: 'cancel', chatId: 'c1', status: 'cancelled', mode: 'write', endedAt: Date.now(), waiting: '要重新做吗' },
    lostRead: { id: 'lostRead', chatId: 'c1', status: 'running', mode: 'read', waiting: '还要查别的吗' },
  });
  let saved = 0;
  const state = { data: { tasks, bindings: {}, seq: 0, closeSince: 1 }, save() { saved++; } };
  new Workers(cfg(), state, () => {}, () => {}, () => {}, () => {});
  for (const id of [...old, 'cancel', 'lostRead']) assert.equal(tasks[id].waiting, undefined, id);
  assert.equal(tasks.open.waiting, '选哪个方案');
  assert.ok(saved > 0);
  const d = buildDigest({ tasks: Object.values(tasks), remindAfterMs: 0 });
  assert.deepEqual(d.items.map((w) => w.id), ['open']);
});

test('已关闭的任务不再被挂上 waiting：取消后那一轮以提问收尾、对它输出 <waiting>、想接着做而被拦下，都不记', async () => {
  const { workers, idle, user, T, router } = rig([
    TASK('g-a', 'HANG'), '<reply>已取消。要换个方式重做吗？</reply><waiting task="g-a">要不要重做</waiting>',
    TASK('g-b'), '<reply>做完了</reply><close task="g-b"/><task resume="g-b" title="再来">做事</task>',
  ]);
  await user('做 A');
  assert.equal(workers.cancel('g-a', 'c1'), true);
  await idle();
  assert.equal(T('g-a').closedBy, 'auto');
  assert.equal(T('g-a').waiting, undefined);
  await user('做 B');
  await idle();
  assert.equal(T('g-b').closedBy, 'router');
  assert.equal(T('g-b').waiting, undefined);
  // owner 说话的一轮里对已关闭的任务输出 <waiting> 也不记
  router.ask = async () => '<reply>好</reply><waiting task="g-b">要不要再改</waiting>';
  await user('g-b 还要改吗');
  await idle();
  assert.equal(T('g-b').waiting, undefined);
});

test('<waiting> 写的是被续接接手的旧任务号：记到最新那次上', async () => {
  const { idle, user, inThread, T } = rig([
    TASK('h-a'), '<reply>做完了</reply>',
    '<reply>接着改</reply><task resume="h-a" title="继续">做事</task>', '<reply>改好了</reply>',
    '<reply>有两个方案</reply><waiting task="h-a">选哪个方案</waiting>',
  ]);
  await user('做 A');
  await idle();
  await inThread('h-a', '再改一下');
  await idle();
  assert.equal(T('h-a').closedBy, 'resumed');
  await user('h-a 怎么样了');
  await idle();
  assert.deepEqual([T('h-a').waiting, T('h-a-2').waiting], [undefined, '选哪个方案']);
});

test('各条关闭路径都清掉 waiting、取消 Pin：/close force、owner 说话轮的强制关闭、取消排队中的（只读自动关、启动时关只读见别的测试）', async () => {
  const { workers, pins, idle, user, T, state } = rig([
    TASK('p-a'), '<reply>做完了，有两个方案。</reply><waiting task="p-a">选哪个方案</waiting>',
    TASK('p-b'), '<reply>做完了。</reply><waiting task="p-b">要不要再改文档</waiting>',
    '<reply>好</reply><close task="p-b"/>',
    '<reply>好</reply><close task="p-b" force="true"/>',
  ]);
  await user('做 A');
  await idle();
  const a = T('p-a');
  assert.equal(a.waiting, '选哪个方案');
  const r = await workers.closeTask('p-a', 'c1', { force: true }); // /close p-a force 走的就是它
  assert.equal(r.closed, true);
  assert.equal(a.waiting, undefined);
  assert.ok(pins.includes(`-${a.anchor}`));
  // router 在 owner 说话的一轮关：先被 waiting 拦下给清单，他坚持后 force 关闭，waiting 清掉
  await user('做 B');
  await idle();
  const b = T('p-b');
  await user('关掉 p-b');
  await idle();
  assert.ok(b.closeRefusedAt && !b.closedAt);
  await user('仍然关闭');
  await idle();
  assert.deepEqual([b.closedBy, b.waiting], ['user', undefined]);
  assert.ok(pins.includes(`-${b.anchor}`));
  // 排队中的被取消：直接关闭，Pin 取消
  const q = workers.enqueueTask({ id: 'p-q', slug: 'p-q', chatId: 'c1', title: '排队', prompt: '做事', mode: 'write', project: 'x' }, '满了');
  q.anchor = 'aq'; q.waiting = '残留';
  assert.equal(workers.cancel('p-q', 'c1'), 'queued');
  assert.deepEqual([q.status, q.closedBy, q.waiting], ['cancelled', 'auto', undefined]);
  assert.ok(pins.includes('-aq'));
  assert.ok(state.data.tasks['p-q']);
});

test('续接的进程起不来：原来那次回到待关闭（遗留不跟着消失），话题的 Pin 留着；之后关闭以它为准并取消 Pin', async () => {
  const { workers, pins, idle, user, inThread, T, router } = rig([
    TASK('f-a'), '<reply>做完了</reply>',
    '<reply>接着改</reply><task resume="f-a" title="继续">做事</task>', '<silent/>', // 后一条是「任务没有启动」那一轮
    TASK('f-b'), '<reply>做完了</reply>',
    '<reply>接着改</reply><task resume="f-b" title="继续">做事</task>',
  ]);
  await user('做 A');
  await idle();
  const anchor = T('f-a').anchor;
  T('f-a').sessionId = 'bad\0id'; // spawn 当场抛错（参数里有 \0），这时原来那次已经被续接关闭过
  await inThread('f-a', '再改一下');
  await idle();
  assert.deepEqual([T('f-a-2').closedBy, Boolean(T('f-a-2').startError)], ['auto', true]);
  assert.deepEqual([isOpen(T('f-a')), T('f-a').closedBy], [true, undefined]);
  assert.deepEqual(pins, [`+${anchor}`]);
  assert.equal((await workers.closeTask('f-a', 'c1')).task.id, 'f-a'); // 关的是它本身，不是没起来的那次
  assert.deepEqual(pins, [`+${anchor}`, `-${anchor}`]);
  // 发开始消息期间才报 spawn 错误：同样还回待关闭，Pin 不取消
  await user('做 B');
  await idle();
  const b = T('f-b').anchor;
  const send = router.send;
  router.send = async (chatId, text, opts) => {
    if (/接着 f-b/.test(text) && !T('f-b-2').closedAt) workers.procs.get('f-b-2').emit('error', new Error('spawn claude ENOENT'));
    return send.call(router, chatId, text, opts);
  };
  await inThread('f-b', '再改一下');
  await idle();
  assert.deepEqual([T('f-b-2').closedBy, Boolean(T('f-b-2').startError)], ['auto', true]);
  assert.equal(isOpen(T('f-b')), true);
  assert.deepEqual(pins.filter((p) => p.endsWith(b)), [`+${b}`]);
});

test('用户取消续接出来的任务：取消的这次照常关闭，原来那次回到待关闭（没合并的分支不消失），Pin 留着', async () => {
  const { workers, pins, idle, user, inThread, T } = rig([
    TASK('k-a', 'DO_COMMIT'), '<reply>改好了</reply>',
    '<reply>接着改</reply><task resume="k-a" title="继续">HANG</task>', '<reply>已取消</reply>',
  ]);
  await user('做 A');
  await idle();
  const anchor = T('k-a').anchor;
  await inThread('k-a', '再改一下');
  assert.equal(T('k-a-2').status, 'running');
  assert.equal(T('k-a').closedBy, 'resumed');
  assert.equal(workers.cancel('k-a-2', 'c1'), true);
  await idle();
  assert.deepEqual([T('k-a-2').status, T('k-a-2').closedBy], ['cancelled', 'auto']);
  assert.deepEqual([isOpen(T('k-a')), T('k-a').closedBy], [true, undefined]);
  assert.deepEqual(pins, [`+${anchor}`, `+${anchor}`]); // 没有取消 Pin
  assert.equal(workers.latestOf(T('k-a')).id, 'k-a'); // 取消的那次不算接手
  // 关闭以原来那次为准：没合并的分支照样拦下
  const r = await workers.closeTask('k-a', 'c1');
  assert.deepEqual([r.closed, r.task.id], [false, 'k-a']);
  assert.match(r.message, /^k-a「标题k-a」 还有没了结的事/);
  assert.equal((await workers.closeTask('k-a', 'c1', { force: true })).closed, true);
  assert.deepEqual(pins, [`+${anchor}`, `+${anchor}`, `-${anchor}`]);
});

// ---------- 概况与提醒 ----------
test('任务概况统计待关闭；待关闭超过设定时间的记进 remind，提醒过就不再提', () => {
  const now = 1_000_000_000;
  const H = 3600_000;
  const T = (id, extra = {}) => ({ id, title: `标题${id}`, status: 'done', startedAt: now - 30 * H, endedAt: now - 2 * H, ...extra });
  const tasks = [
    T('fresh'), T('stale', { endedAt: now - 25 * H }), T('asked', { endedAt: now - 30 * H, closeRemindedAt: now - H }),
    T('wait', { waiting: '要不要合并' }), T('closed', { closedAt: now - H }), { id: 'run', title: '跑', status: 'running', startedAt: now - H },
  ];
  const d = buildDigest({ tasks, now, since: now - 600_000, remindAfterMs: 24 * H });
  assert.deepEqual([d.running, d.waiting, d.pending, d.finished], [1, 1, 3, 0]);
  // 这次要提醒的 stale 编进了「等你回复」，「待关闭」里不再列一遍，表头计数跟着显示的走
  assert.match(d.text, /进行中 1 · 等你回复 2 · 待关闭 2 · 最近完成 0/);
  assert.match(d.text, /2\. stale {2}标题stale：结束超过 24 小时还没关闭/);
  assert.match(d.text, /待关闭（不要了可以发 \/close 任务号）\n· fresh {2}标题fresh（✓，已结束 2 小时 0 分钟）\n· asked {2}标题asked（✓，已结束 30 小时 0 分钟，一直没关）/);
  assert.equal(d.text.match(/· stale|\. stale/g).length, 1);
  assert.doesNotMatch(d.text, /· closed/);
  assert.deepEqual(d.remind, ['stale']);
  // 提醒过之后 remind 清空，hash 随之变化一次，之后保持不变；stale 回到「待关闭」
  tasks[1].closeRemindedAt = now;
  const d2 = buildDigest({ tasks, now, since: now - 600_000, remindAfterMs: 24 * H });
  assert.deepEqual(d2.remind, []);
  assert.match(d2.text, /等你回复 1 · 待关闭 3 ·[\s\S]*· stale {2}标题stale（✓，已结束 25 小时 0 分钟，一直没关）/);
  assert.notEqual(d2.hash, d.hash);
  assert.equal(buildDigest({ tasks, now: now + H, since: now - 600_000, remindAfterMs: 24 * H }).hash, d2.hash);
  assert.deepEqual(buildDigest({ tasks: [T('stale', { endedAt: now - 99 * H })], now, remindAfterMs: 0 }).remind, []); // 0 = 不提醒
  // 只有一个待关闭太久的任务时，守护进程照样看得到有事（计数含它）
  const only = buildDigest({ tasks: [T('stale', { endedAt: now - 25 * H })], now, remindAfterMs: 24 * H });
  assert.deepEqual([only.pending, only.items.length], [1, 1]);
  assert.doesNotMatch(only.text, /待关闭（/);
  // 旧做法（概况交给 router 判断）：不编成等 owner 回复的事，留在「待关闭」里，仍记进 remind
  const legacy = buildDigest({ tasks: [T('stale', { endedAt: now - 25 * H })], now, remindAfterMs: 24 * H, staleAsItems: false });
  assert.deepEqual([legacy.items.length, legacy.remind], [0, ['stale']]);
  assert.match(legacy.text, /等你回复 0 · 待关闭 1 ·[\s\S]*· stale {2}标题stale（✓，已结束 25 小时 0 分钟，一直没关）/);
  assert.doesNotMatch(legacy.text, /按编号答复/);
});

test('任务概况的「等你回复」不算已关闭 / 已取消的任务：残留的 waiting、挂在它们身上的确认请求都不列', () => {
  const now = 1_000_000_000;
  const T = (id, extra = {}) => ({ id, title: `标题${id}`, status: 'done', startedAt: now - 9e6, endedAt: now - 6e5, ...extra });
  const tasks = [
    T('open', { waiting: '要不要合并' }),
    T('closed', { waiting: '要不要合并', closedAt: now - 1000 }),
    T('cancel', { status: 'cancelled', waiting: '要重新做吗' }), // 没记 closedAt 的取消也不算
  ];
  const approvals = [{ taskId: 'closed', req: 'r1', asked: true, text: 'git push' }, { taskId: 'open', req: 'r2', asked: true, text: 'git push' }];
  const d = buildDigest({ tasks, approvals, now, remindAfterMs: 0 });
  assert.deepEqual(d.items.map((w) => `${w.id}|${w.req || ''}`), ['open|r2', 'open|']);
  assert.equal(d.waiting, 2);
  assert.match(d.text, /等你回复 2 ·/);
  assert.doesNotMatch(d.text.split('待关闭（')[0], /closed|cancel/); // 「最近完成」里照常列
});

// ---------- 守护进程：/close、/clean、旧数据 ----------
test('守护进程：/close 指令、/clean 不绕过确认、state.json 里的旧任务视为已关闭', async () => {
  const repo = makeRepo();
  fs.writeFileSync(paths.state, JSON.stringify({
    sessions: {}, bindings: { g1: repo }, groups: { g1: { name: 'x 干活群', project: repo } }, anchors: { old: 'old-task' }, seq: 0,
    tasks: { 'old-task': { id: 'old-task', chatId: 'g1', title: '旧任务', status: 'done', mode: 'write', engine: 'claude', startedAt: 1, endedAt: 2, anchor: 'old' } },
  }));
  const { runDaemon } = await import('../src/daemon.mjs');
  const sent = [];
  const pins = [];
  let seq = 0;
  let onMessage;
  const transport = {
    name: 'fake',
    async start(fn) { onMessage = fn; },
    async send(chatId, text, opts = {}) { const id = `m${++seq}`; sent.push({ id, chatId, text, ...opts }); return { id }; },
    async sendPost(chatId, title, rows, opts = {}) { const id = `m${++seq}`; sent.push({ id, chatId, text: [title, ...rows.map((r) => r.map((x) => x.text).join(''))].join('\n'), ...opts }); return { id }; },
    async pin(messageId, on) { pins.push(`${on ? '+' : '-'}${messageId}`); },
  };
  const d = await runDaemon(transport, cfg());
  const { state, router, workers } = d;
  try {
    const say = (text, extra = {}) => onMessage({ chatId: 'g1', senderId: 'owner', text, chatType: 'group', mentioned: true, messageId: `u${++seq}`, ...extra });
    const idle = () => until(() => workers.running().length === 0 && router.inflight === 0, '守护进程空闲');
    const routerSays = (...outs) => fs.writeFileSync(routerQueue, outs.map((o) => JSON.stringify(o)).join('\n') + '\n');
    const last = () => sent.at(-1).text;
    const T = (id) => state.data.tasks[id];

    // 旧数据：升级前结束的任务已关闭，概况里没有待关闭
    assert.equal(T('old-task').closedBy, 'legacy');
    await say('/status');
    assert.match(last(), /待关闭 0/);
    await say('/close');
    assert.equal(last(), '没有待关闭的任务。用法：/close 任务号');
    await say('/close old-task');
    assert.equal(last(), 'old-task 已经关闭。');
    await say('/close nope');
    assert.equal(last(), '找不到任务 nope。');

    // 派一个会提交的任务：跑完后待关闭，Pin 还在
    routerSays(TASK('fix-a', 'DO_COMMIT'), '<reply>改好了，分支还没合并。是否关闭这个任务？</reply>');
    await say('修 A');
    await until(() => T('fix-a')?.status === 'done' && router.inflight === 0, 'fix-a 跑完并转述');
    const a = T('fix-a');
    assert.deepEqual(pins, [`+${a.anchor}`]);
    assert.equal(isOpen(a), true);
    await say('/status');
    assert.match(last(), /待关闭 1[\s\S]*待关闭（不要了可以发 \/close 任务号）\n· fix-a/);
    await say('/close');
    assert.match(last(), /^待关闭的任务：\n· fix-a {2}标题fix-a\n/);
    // 提问人发 /close：不处理（干活群里别人说话一律不理）
    await onMessage({ chatId: 'g1', senderId: 'stranger', text: '/close fix-a', chatType: 'group', mentioned: true, messageId: 'ux' });
    assert.equal(isOpen(a), true);

    // 有没合并的分支：/close 先列清单，不关闭
    await say('/close fix-a');
    assert.match(last(), /^fix-a「标题fix-a」 还有没了结的事，先不关闭：\n· 分支 botproxy\/fix-a 有 1 个提交还没合并进主目录当前分支 main：[^\n]*\n仍要关闭吗？/);
    assert.equal(state.data.notices[sent.at(-1).id], 'fix-a');
    assert.equal(isOpen(a), true);
    assert.deepEqual(pins, [`+${a.anchor}`]);
    // 合并之后（没有上游，不查推送）：/close 直接关闭，取消 Pin
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'botproxy/fix-a');
    await say('/close fix-a');
    assert.match(last(), /^✓ 已关闭 fix-a「标题fix-a」。/);
    assert.equal(a.closedBy, 'user');
    assert.deepEqual(pins, [`+${a.anchor}`, `-${a.anchor}`]);
    // 落盘了
    assert.ok(JSON.parse(fs.readFileSync(paths.state, 'utf8')).tasks['fix-a'].closedAt);

    // /close 任务号 force：直接强制关闭，并说明留下了什么
    routerSays(TASK('fix-b', 'DO_COMMIT'), '<reply>改好了。</reply>');
    await say('修 B');
    await until(() => T('fix-b')?.status === 'done' && router.inflight === 0, 'fix-b 跑完并转述');
    await say('/close fix-b force');
    assert.match(last(), /^✓ 已关闭 fix-b「标题fix-b」。\n（按你的要求强制关闭，留下：分支 botproxy\/fix-b 有 1 个提交还没合并/);

    // 在任务的话题里发 /close：不用写任务号；router 根据用户的话输出 <close> 也行
    routerSays(TASK('fix-c'), '<reply>做完了，没有改动。是否关闭这个任务？</reply>');
    await say('修 C');
    await until(() => T('fix-c')?.status === 'done' && router.inflight === 0, 'fix-c 跑完并转述');
    const c = T('fix-c');
    await say('/close', { rootId: c.anchor, inThread: true });
    assert.deepEqual({ text: last(), replyTo: sent.at(-1).replyTo }, { text: '✓ 已关闭 fix-c「标题fix-c」。', replyTo: c.anchor });
    routerSays(TASK('fix-d'), '<reply>做完了。是否关闭这个任务？</reply>', '<close task="fix-d"/>');
    await say('修 D');
    await until(() => T('fix-d')?.status === 'done' && router.inflight === 0, 'fix-d 跑完并转述');
    // 在任务通知上点 OK：等于回复「可以」，由 router 判断后输出 <close>
    const noticeId = Object.entries(state.data.notices).find(([, id]) => id === 'fix-d')[0];
    await onMessage({ reaction: 'OK', parentId: noticeId, senderId: 'owner' });
    await idle();
    assert.equal(T('fix-d').closedBy, 'user');
    assert.match(JSON.parse(fs.readFileSync(routerLog, 'utf8').trim().split('\n').pop()), /^\[用户回复了任务 fix-d「标题fix-d」的通知\]\n（点了表情 OK/);

    // /clean 不绕过确认：没关闭且有未了结的事 → 不关也不清理；force 才继续（未合并的分支仍然保留）
    routerSays(TASK('fix-e', 'DO_COMMIT'), '<reply>改好了。</reply>');
    await say('修 E');
    await until(() => T('fix-e')?.status === 'done' && router.inflight === 0, 'fix-e 跑完并转述');
    const e = T('fix-e');
    await say('/clean fix-e');
    assert.match(last(), /^fix-e 还没有关闭，而且有没了结的事，worktree 没有清理：\n· 分支 botproxy\/fix-e 有 1 个提交还没合并[^\n]*\n仍要关闭并清理，发 \/clean fix-e force。$/);
    assert.equal(isOpen(e), true);
    assert.ok(fs.existsSync(e.worktree.path));
    await say('/clean fix-e force');
    assert.match(last(), /^fix-e：任务已关闭（强制）；worktree 已移除，分支 botproxy\/fix-e 保留（分支 botproxy\/fix-e 有还没合并的提交，保留）。$/);
    assert.ok(e.closedAt);
    assert.ok(!fs.existsSync(e.worktree.path));
    // 没有未了结的事时，/clean 等于确认关闭：关闭并清理
    routerSays(TASK('fix-f', 'DO_COMMIT'), '<reply>改好了。</reply>');
    await say('修 F');
    await until(() => T('fix-f')?.status === 'done' && router.inflight === 0, 'fix-f 跑完并转述');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'botproxy/fix-f');
    await say('/clean fix-f');
    assert.equal(last(), 'fix-f：任务已关闭；worktree 已移除，分支 botproxy/fix-f 已删除。');
    assert.equal(T('fix-f').closedBy, 'user');
  } finally {
    await d.shutdown();
  }
});
