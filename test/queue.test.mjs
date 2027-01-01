// 并发上限与排队：超过 worker.maxPerProject / maxConcurrent 时任务排队而不是被拒绝，有名额时按先后自动启动；
// 排队中的任务在【任务状态】和任务概况里看得出来、可以取消；没启动成功（排队排满、参数不对、排队后起不来、进程起不来）一律告诉 router。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-queue-')));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' });
// 假的 claude（只当任务用；router 的输出由测试直接给）：指令里有 WAITFILE=路径 时等那个文件出现才结束，用来占住名额
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
if (process.argv.includes('--input-format') && process.argv.includes('--no-session-persistence')) process.exit(0); // MCP 探测
const fs = require('node:fs');
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  const finish = () => {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.txt' } }] } });
    out({ type: 'result', is_error: false, result: '做完了', session_id: 's-' + Date.now() });
  };
  const m = input.match(/WAITFILE=(\\S+)/);
  if (!m) return finish();
  const iv = setInterval(() => { if (fs.existsSync(m[1])) { clearInterval(iv); finish(); } }, 20);
});
`, { mode: 0o755 });
const PATH0 = `${bin}${path.delimiter}${process.env.PATH}`;
process.env.PATH = PATH0;
const root = path.join(tmp, 'ws');
const wtRoot = path.join(tmp, 'wts');
const flags = path.join(tmp, 'flags');
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(flags);

const { Router } = await import('../src/router.mjs');
const { Workers } = await import('../src/workers.mjs');
const { git } = await import('../src/worktree.mjs');
const { buildDigest, shouldPost } = await import('../src/digest.mjs');
const { isOpen } = await import('../src/close.mjs');
const { DEFAULT_CONFIG, loadConfig, paths, ensureHome } = await import('../src/config.mjs');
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
/** 占名额的指令：release(name) 之前一直不结束。 */
const hold = (name) => `干活 WAITFILE=${path.join(flags, name)}`;
const release = (name) => fs.writeFileSync(path.join(flags, name), '');

const cfg = (worker = {}) => ({
  router: { tools: [], ackAfterSec: 999, timeoutSec: 30 },
  worker: {
    workspaceRoot: root, defaultCwd: root, worktreeRoot: wtRoot, defaultEngine: 'claude', maxConcurrent: 100, maxPerProject: 20,
    timeoutMin: 5, approvalTimeoutMin: 1, resultMaxChars: 6000, claudeArgs: [], codexArgs: [], progressMin: [], digestMin: 0, closeRemindHours: 24, ...worker,
  },
  feishu: { allowedOpenIds: ['owner'] }, autoUpdate: { enabled: false },
});

/** 真的 Workers（假 claude 进程）+ Router（router 的输出按顺序从 raws 里取，收到的输入记在 asked）。 */
function rig({ raws = [], worker = {}, tasks = () => ({}), dir = null } = {}) {
  const repo = dir || makeRepo();
  const state = { data: { sessions: {}, tasks: tasks(repo), bindings: { c1: repo }, anchors: {}, inbox: [], pendingStarts: [], lookups: {}, seq: 0, closeSince: 1 }, save() {} };
  const c = cfg(worker);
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
  const user = (text, ctx = {}) => router.enqueue('c1', `[用户消息]\n${text}`, { msgId: `u${++seq}`, senderId: 'owner', owner: true, ...ctx });
  const start = (slug, prompt, extra = {}) => workers.start({ chatId: 'c1', prompt, cwd: repo, title: `标题${slug}`, slug, mode: 'read', ...extra });
  const idle = () => until(() => workers.running().length === 0 && workers.queued().length === 0 && router.inflight === 0, '任务跑完、router 空闲');
  return { repo, state, workers, router, sent, pins, asked, user, start, idle, T: (id) => state.data.tasks[id] };
}
const TASK = (slug, body, mode = 'read') => `<task slug="${slug}" mode="${mode}" title="标题${slug}">${body}</task>`;

// ---------- 缺省值 ----------
test('缺省上限：同一项目 20 个、所有项目合计 100 个、排队最多 50 个，单个任务 180 分钟；配置文件显式写了的以配置文件为准', () => {
  assert.equal(DEFAULT_CONFIG.worker.maxPerProject, 20);
  assert.equal(DEFAULT_CONFIG.worker.maxConcurrent, 100);
  assert.equal(DEFAULT_CONFIG.worker.maxQueued, 50);
  assert.equal(DEFAULT_CONFIG.worker.timeoutMin, 180);
  try {
    fs.writeFileSync(paths.config, JSON.stringify({ worker: { timeoutMin: 9 } }));
    const c = loadConfig();
    assert.equal(c.worker.maxPerProject, 20);
    assert.equal(c.worker.maxConcurrent, 100);
    assert.equal(c.worker.timeoutMin, 9);
    // 旧版本 init 写出的配置文件带着当时的缺省值（6 / 3）：新缺省值对它不生效
    fs.writeFileSync(paths.config, JSON.stringify({ worker: { maxConcurrent: 6, maxPerProject: 3 } }));
    const old = loadConfig();
    assert.equal(old.worker.maxConcurrent, 6);
    assert.equal(old.worker.maxPerProject, 3);
  } finally { fs.rmSync(paths.config, { force: true }); }
});

// ---------- 排队与自动启动 ----------
test('非 git 目录和没有提交的仓库：write 在原目录执行，子代理收到直接改的说明', async (t) => {
  const plain = fs.mkdtempSync(path.join(root, 'plain-'));
  const empty = fs.mkdtempSync(path.join(root, 'empty-'));
  git(empty, 'init', '-q');
  const r = rig({ dir: plain });
  const launch = t.mock.method(r.workers, 'launch');
  for (const cwd of [plain, empty]) {
    const task = r.start('direct', '改文件', { mode: 'write', cwd });
    assert.equal(task.status, 'running');
    assert.equal(task.cwd, cwd);
    assert.ok(!task.worktree);
    const { input } = launch.mock.calls.at(-1).arguments[0];
    assert.match(input, /\[工作区说明\].*原目录直接改.*改动立刻生效.*没有.*分支.*不用提交.*不要动.*无关的文件/);
  }
  await r.idle();
});

test('同一非 git 目录的 write 排队，read 可以并行，前一个 write 结束后自动启动下一个', async (t) => {
  const dir = fs.mkdtempSync(path.join(root, 'direct-'));
  const r = rig({ dir, raws: [TASK('direct-a', hold('direct-a'), 'write') + TASK('direct-b', hold('direct-b'), 'write')] });
  t.after(() => { release('direct-a'); release('direct-b'); });
  await r.user('改两处');
  const a = r.T('direct-a'), b = r.T('direct-b');
  assert.equal(a.status, 'running');
  assert.equal(b.status, 'queued');
  assert.ok(r.sent.some(m => m.text.startsWith('⏳ direct-b') && m.text.includes('⏳ 排队中')));
  const read = r.start('direct-read', '查看');
  assert.equal(read.status, 'running');
  await until(() => read.status === 'done');
  assert.equal(b.status, 'queued', 'read 结束不能让第二个 write 提前启动');
  release('direct-a');
  await until(() => b.status === 'running', '第二个 write 自动启动');
  assert.equal(a.status, 'done');
  release('direct-b');
  await r.idle();
  assert.equal(b.status, 'done');
  assert.equal(r.sent.filter(m => m.text.startsWith('▶ direct-b 排队约')).length, 1);
});

test('有提交的 git 仓库可同时运行多个 write，各用独立的 worktree', async () => {
  const r = rig();
  const a = r.start('git-a', '改文件', { mode: 'write' });
  const b = r.start('git-b', '改文件', { mode: 'write' });
  assert.equal(a.status, 'running');
  assert.equal(b.status, 'running');
  assert.notEqual(a.worktree.path, b.worktree.path);
  await r.idle();
});

test('超过同一项目的上限：排队而不是拒绝；名额空出来后按先后顺序自动启动', async () => {
  const { workers, start, T, idle } = rig({ worker: { maxPerProject: 1 } });
  assert.equal(start('q-a', hold('q-a')).status, 'running');
  const b = start('q-b', hold('q-b'));
  const c = start('q-c', hold('q-c'));
  assert.equal(b.status, 'queued');
  assert.equal(c.status, 'queued');
  assert.match(b.queueReason, /^项目 .*proj\d+ 同时运行的任务已达上限 1 个$/);
  assert.equal(b.startedAt, undefined);
  assert.deepEqual(workers.queued('c1').map((t) => t.id), ['q-b', 'q-c']);
  assert.equal(workers.queueAhead(b), 0);
  assert.equal(workers.queueAhead(c), 1);
  assert.equal(workers.running().length, 1);
  assert.equal(isOpen(b), false, '排队中不算待关闭');

  release('q-a');
  await until(() => T('q-b').status === 'running', 'q-b 自动启动');
  assert.equal(T('q-c').status, 'queued', '同一项目仍然只能跑 1 个');
  assert.equal(workers.queueAhead(T('q-c')), 0);
  assert.ok(T('q-b').startedAt && !T('q-b').pending, '启动后不再留着排队用的指令');
  release('q-b');
  await until(() => T('q-c').status === 'running', 'q-c 接着启动');
  release('q-c');
  await idle();
  assert.deepEqual(['q-a', 'q-b', 'q-c'].map((id) => T(id).status), ['done', 'done', 'done']);
  assert.ok(T('q-b').startedAt <= T('q-c').startedAt);
});

test('超过全 bot 的上限也排队；某个项目满了只跳过它，后面别的项目的照常启动', async () => {
  const { workers, start, T, idle } = rig({ worker: { maxConcurrent: 2, maxPerProject: 1 } });
  const p2 = makeRepo();
  start('g-a', hold('g-a'));
  assert.match(start('g-b', hold('g-b')).queueReason, /^项目 /);
  assert.equal(start('g-c', hold('g-c'), { cwd: p2 }).status, 'running');
  const d = start('g-d', hold('g-d'), { cwd: p2 });
  assert.equal(d.queueReason, '所有项目同时运行的任务已达上限 2 个');

  release('g-c'); // 空出一个：g-b 的项目还满着，跳过它启动 g-d
  await until(() => T('g-d').status === 'running', 'g-d 启动');
  assert.equal(T('g-b').status, 'queued');
  release('g-a');
  await until(() => T('g-b').status === 'running', 'g-b 启动');
  release('g-b'); release('g-d');
  await idle();
  assert.equal(workers.running().length, 0);
});

test('router 派的任务排队：群里说明排队中、前面还有几个；【任务状态】和任务概况都标出排队中；有名额时在话题里说已开始', async () => {
  const r = rig({ worker: { maxPerProject: 1 }, raws: [`<reply>派了</reply>${TASK('r-a', hold('r-a'))}${TASK('r-b', hold('r-b'))}`] });
  await r.user('做两件事');
  const head = r.sent.find((m) => m.text.startsWith('⏳ r-b'));
  assert.ok(head, '排队的任务在主聊天流发「⏳ … 排队中」');
  assert.match(head.text, /⏳ r-b 标题r-b（claude · 排查 · .*proj\d+）\n⏳ 排队中：项目 .* 同时运行的任务已达上限 1 个，前面还有 0 个排队的任务。有名额时自动开始，不要了发 \/cancel r-b。\n进度和结果在这条消息的话题里。/);
  const anchor = r.T('r-b').anchor;
  assert.ok(anchor);
  assert.ok(r.pins.includes(`+${anchor}`), '排队中的任务也 Pin');
  assert.ok(r.sent.some((m) => m.replyTo === anchor && m.text.startsWith('交给子代理的指令')), '话题照样建好');

  await r.user('进度？');
  assert.match(r.asked.at(-1), /- r-b \[queued·排队中，前面还有 0 个；项目 .* 同时运行的任务已达上限 1 个，有名额时自动启动，不用重派\] read claude .* 「标题r-b」 已排队 \d+s/);
  assert.match(r.asked.at(-1), /- r-a \[running\]/);

  const d = buildDigest({ tasks: Object.values(r.state.data.tasks), queueAhead: (t) => r.workers.queueAhead(t) });
  assert.match(d.text, /进行中 1 · 排队中 1 · 等你回复 0 · 待关闭 0 · 最近完成 0/);
  assert.match(d.text, /排队中（超过同时运行的上限，有名额时自动开始；不要了发 \/cancel 任务号）\n· r-b  标题r-b（已排队 不到 1 分钟，前面还有 0 个）/);
  assert.equal(d.queued, 1);
  assert.equal(shouldPost({ ...d, running: 0, waiting: 0, finished: 1 }, { hash: 'x', at: 0 }, { everyMin: 15 }), true, '排队中算还有事在进行');

  release('r-a');
  await until(() => r.T('r-b').status === 'running', 'r-b 自动启动');
  await until(() => r.sent.some((m) => m.text.startsWith('▶ r-b 排队约')), '话题里说已开始');
  const started = r.sent.find((m) => m.text.startsWith('▶ r-b 排队约'));
  assert.equal(started.replyTo, anchor);
  assert.match(started.text, /^▶ r-b 排队约 1 分钟后已开始（claude · .* · 排查 · /);
  release('r-b');
  await r.idle();
});

// ---------- 取消 ----------
test('排队中的任务可以取消：从排队里拿掉、直接关闭、取消 Pin，空出名额时也不会再启动', async () => {
  const r = rig({ worker: { maxPerProject: 1 }, raws: [
    `<reply>派了</reply>${TASK('c-a', hold('c-a'))}${TASK('c-b', hold('c-b'))}${TASK('c-c', hold('c-c'))}`,
    '<reply>好的</reply><cancel id="c-b"/>',
  ] });
  await r.user('做三件事');
  assert.equal(r.T('c-b').status, 'queued');
  assert.match((await r.workers.closeTask('c-b', 'c1')).message, /c-b 还在排队，没有开始；不要了发 \/cancel c-b。/);

  await r.user('c-b 不要了');
  assert.ok(r.sent.some((m) => m.text.includes('已取消 c-b（还在排队，没有开始）')));
  const b = r.T('c-b');
  assert.equal(b.status, 'cancelled');
  assert.ok(b.closedAt && !b.pending && !b.startedAt);
  assert.ok(r.pins.includes(`-${b.anchor}`));
  assert.deepEqual(r.workers.queued().map((t) => t.id), ['c-c']);
  assert.equal(r.workers.queueAhead(r.T('c-c')), 0, '前面的取消后往前挪');
  assert.equal(r.workers.cancel('c-b', 'c1'), false, '已经取消的不再算');
  // 直接调用（/cancel 指令走这里）
  assert.equal(r.workers.cancel('c-c', 'c1'), 'queued');

  release('c-a');
  await r.idle();
  assert.equal(r.T('c-b').status, 'cancelled');
  assert.equal(r.T('c-c').status, 'cancelled');
  assert.ok(!r.T('c-b').startedAt && !r.T('c-c').startedAt, '取消的排队任务没有启动过');
  assert.match(await r.router.statusBlock('c1'), /- c-b \[cancelled·没有启动·已关闭\]/);
});

// ---------- 没启动成功一律告诉 router ----------
test('排队也满了：任务不启动，群里说一句，并作为「[任务没有启动 …]」事件交给 router；那一轮 router 可以调整后重派一次，再没启动就不许再派', async () => {
  const r = rig({ worker: { maxPerProject: 1, maxQueued: 1 }, raws: [
    `<reply>派了</reply>${TASK('f-a', hold('f-a'))}${TASK('f-b', hold('f-b'))}${TASK('f-c', '第三件')}`,
    `<reply>f-c 没启动，排队已满</reply>${TASK('f-d', '重试')}`,
    `<reply>还是排满</reply>${TASK('f-e', '再试')}`,
  ] });
  await r.user('做三件事');
  assert.equal(r.T('f-b').status, 'queued');
  assert.equal(r.T('f-c'), undefined, '排队满了：没有任务记录');
  assert.ok(r.sent.some((m) => /^✗ 任务「标题f-c」没有启动：项目 .* 同时运行的任务已达上限 1 个，排队的任务也已满 1 个$/.test(m.text)));
  await until(() => r.asked.length >= 2 && r.router.inflight === 0, 'router 收到没启动的事件');
  const ev = r.asked[1];
  assert.match(ev, /^\[任务没有启动 标题=「标题f-c」\]\n原因：项目 .* 同时运行的任务已达上限 1 个，排队的任务也已满 1 个\n（系统已经在群里发了/);
  assert.match(ev, /这件事一点都没做，也没有排队/);
  // 这一轮 router 重派了一次（系统放行），还是排满；再下一轮想再派：不启动，改成问用户
  await until(() => r.asked.length >= 3 && r.router.inflight === 0, 'router 收到重派也没启动的事件');
  assert.match(r.asked[2], /^\[任务没有启动 标题=「标题f-d」\]/);
  assert.equal(r.T('f-d'), undefined);
  assert.equal(r.T('f-e'), undefined);
  assert.ok(r.sent.some((m) => /^没有启动：任务「标题f-e」。原因：重派的又没有启动，系统不再自动重派。/.test(m.text) && m.mention === 'owner' && !m.replyTo));
  assert.ok(r.sent.some((m) => m.text === 'f-c 没启动，排队已满'), 'router 照实告诉用户');
  release('f-a'); release('f-b');
  await r.idle();
});

test('其他原因没启动（目录不存在等）：同一轮里几个一起失败，合成一条事件交给 router', async () => {
  const r = rig({ raws: [`<reply>派了</reply><task slug="x-a" mode="read" title="甲" cwd="${path.join(root, 'nope')}">a</task><task resume="ghost" title="乙">b</task>`] });
  await r.user('做');
  await until(() => r.asked.length >= 2, 'router 收到没启动的事件');
  assert.match(r.asked[1], /^\[任务没有启动 共 2 个\]\n- 「甲」：工作目录不存在：.*nope\n- 「乙」：找不到可续接的任务 ghost\n/);
  await r.idle();
});

test('排队后到启动时出错（目录被删了）：记为没有启动、自动关闭、取消 Pin，话题里记一笔，并告诉 router 哪个任务、什么原因', async () => {
  const plain = path.join(root, 'plain-dir');
  fs.mkdirSync(plain);
  const r = rig({ dir: plain, worker: { maxPerProject: 1 }, raws: [`<reply>派了</reply>${TASK('l-a', hold('l-a'))}${TASK('l-b', '后面的')}`] });
  await r.user('做两件事');
  const anchor = r.T('l-b').anchor;
  assert.equal(r.T('l-b').status, 'queued');
  fs.rmSync(plain, { recursive: true, force: true });
  release('l-a');
  await until(() => r.asked.some((x) => x.startsWith('[任务没有启动 id=l-b')), 'router 收到 l-b 没启动的事件');
  const b = r.T('l-b');
  assert.equal(b.status, 'failed');
  assert.match(b.startError, /^工作目录不存在/);
  assert.ok(b.closedAt, '什么都没做：直接关闭，不进待关闭');
  assert.ok(r.pins.includes(`-${anchor}`));
  assert.ok(r.sent.some((m) => m.replyTo === anchor && /^✗ l-b 排队后没有启动：工作目录不存在/.test(m.text)));
  const ev = r.asked.find((x) => x.startsWith('[任务没有启动 id=l-b'));
  assert.match(ev, /^\[任务没有启动 id=l-b 标题=「标题l-b」 排队 \d+s 后启动失败\]\n原因：工作目录不存在：.*plain-dir\n（这个任务排队后到启动时出了错，一点都没做，已经自动关闭/);
  await r.idle();
  assert.match(await r.router.statusBlock('c1'), /- l-b \[failed·没有启动：工作目录不存在[^\]]*·已关闭\]/);
});

test('子代理进程根本起不来（找不到命令）：任务结束的事件里写明没有启动成功', async () => {
  const r = rig();
  process.env.PATH = path.join(tmp, 'no-such-dir');
  let t;
  try { t = r.start('e-a', '做事'); } finally { process.env.PATH = PATH0; }
  await until(() => r.asked.length >= 1 && r.router.inflight === 0, 'router 收到任务结束');
  assert.equal(t.status, 'failed');
  assert.match(t.startError, /ENOENT/);
  assert.match(r.asked[0], /^\[任务结束 id=e-a 状态=failed[\s\S]*\[没有启动成功\] 子代理进程没能启动（[^）]*ENOENT[^）]*），这件事一点都没做/);
  assert.ok(t.closedAt, '什么都没做：直接关闭，不用问');
  assert.match(r.asked[0], /\[关闭\] 这个任务没有启动成功，什么都没做，已经自动关闭/);
});

// ---------- 重启 ----------
test('bot 退出时还在排队的任务：退出途中不启动，重启后照样排着，并按先后启动', async () => {
  const r = rig({ worker: { maxPerProject: 1 } });
  r.start('s-a', hold('s-a-never'));
  r.start('s-b', '排着的');
  r.workers.killAll(); // 退出：杀掉在跑的，空出的名额不再启动排队的
  await until(() => r.T('s-a').status !== 'running', 's-a 被杀掉');
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(r.T('s-b').status, 'queued');

  // 重启：新的进程从同一份状态起来；在跑的记为中断，排队的留着，recover 时启动
  const done = [];
  const w2 = new Workers(cfg({ maxPerProject: 1 }), r.state, (t) => done.push(t.id), () => {}, () => {}, () => {});
  assert.equal(r.T('s-b').status, 'queued');
  w2.drainQueue();
  assert.equal(r.T('s-b').status, 'running');
  await until(() => done.includes('s-b'), 's-b 跑完');
  assert.equal(r.T('s-b').status, 'done');
});

test('任务是不是 owner 交代的：续接、排队、从排队里启动、重启之后都还记着', async () => {
  const r = rig({ worker: { maxPerProject: 1 }, raws: [TASK('o-a', '第一次'), '<silent/>', `<task resume="o-a" title="接着">${hold('o-a2')}</task>${TASK('o-b', '排着的')}`] });
  await r.user('办一下');
  await r.idle();
  assert.equal(r.T('o-a').boss, true);
  await r.user('接着做，再办一件');
  assert.deepEqual(['o-a-2', 'o-b'].map((id) => [r.T(id).status, r.T(id).boss]), [['running', true], ['queued', true]]);
  r.router.stopping = true;
  r.workers.killAll();
  await until(() => r.T('o-a-2').status !== 'running', 'o-a-2 被杀掉');

  // 重启：从落盘的状态起来
  const state = { data: JSON.parse(JSON.stringify(r.state.data)), save() {} };
  const done = [];
  const w2 = new Workers(cfg({ maxPerProject: 1 }), state, (t) => done.push([t.id, t.boss]), () => {}, () => {}, () => {});
  w2.drainQueue();
  await until(() => done.length, 'o-b 跑完');
  assert.deepEqual(done, [['o-b', true]]);
  assert.equal(state.data.tasks['o-a-2'].boss, true);
});
