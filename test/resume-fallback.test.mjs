// 续接时旧会话已经不在了：同一个任务里自动开新会话、带上交接内容重来一次；别的失败不重试。两种引擎都测。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-fallback-')));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
const bin = path.join(tmp, 'bin');
const store = path.join(tmp, 'sessions'); // 假引擎的会话：一个会话一个文件，删掉就是「会话不存在」
fs.mkdirSync(bin);
fs.mkdirSync(store);
const callLog = path.join(tmp, 'calls.log');
// 假的引擎，报错的输出照真的来（claude 2.1.358、codex-cli 0.177.4 用无效会话号实际跑出来的）。这次的指令里写：
// HOLD 挂住不结束；SLOW 续接时拖一会儿才报会话不存在；NOFRESH 开新会话时也报同样的错；REFUSED 一启动就因为别的原因退出；
// BROKE 接上会话干了活之后失败，输出里还带着「会话不存在」的字样。
const common = `
const fs = require('node:fs');
const args = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const has = (sid) => fs.existsSync(${JSON.stringify(store)} + '/' + sid);
const create = () => { const sid = require('node:crypto').randomUUID(); fs.writeFileSync(${JSON.stringify(store)} + '/' + sid, ''); return sid; };
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const ask = input.split('[这次的指令]\\n').pop().split('\\n')[0];
  fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify({ task: process.env.BOTPROXY_TASK_ID, old, input, at: Date.now() }) + '\\n');
  if (ask.includes('REFUSED')) return refused();
  if (old ? !has(old) : ask.includes('NOFRESH')) return setTimeout(() => missing(old || create()), ask.includes('SLOW') ? 700 : 0);
  const sid = old || create();
  begin(sid);
  if (ask.includes('BROKE')) return broke(sid);
  if (ask.includes('HOLD')) return setInterval(() => {}, 1000);
  end(sid, '完成：' + ask);
});`;
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
if (process.argv.includes('--input-format') && process.argv.includes('--no-session-persistence')) process.exit(0); // MCP 探测
const i = process.argv.indexOf('--resume');
const old = i < 0 ? '' : process.argv[i + 1];
${common}
const fail = (session_id, error, more) => { process.stderr.write(error + '\\n'); out({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, session_id, errors: [error], ...more }); process.exitCode = 1; };
function missing(sid) { fail(sid, 'No conversation found with session ID: ' + sid, { startup_failure_reason: 'resume_target_not_found' }); }
function refused() { fail('${randomUUID()}', 'Error: something else is wrong', {}); }
function begin(session_id) {
  out({ type: 'system', subtype: 'init', session_id });
  out({ type: 'assistant', session_id, message: { usage: { input_tokens: 10 }, content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } });
}
function broke(sid) { fail(sid, 'No conversation found with session ID: ' + sid, {}); }
function end(session_id, result) { out({ type: 'result', is_error: false, result, session_id }); }
`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node
const old = process.argv[3] === 'resume' ? process.argv[4] : '';
${common}
const fail = (error) => { process.stderr.write(error + '\\n'); process.exitCode = 1; };
function missing(sid) { fail('Error: thread/resume: thread/resume failed: no rollout found for thread id ' + sid + ' (code -32600)'); }
function refused() { fail('Error: thread/resume: thread/resume failed: error loading config (code -32600)'); }
function begin(sid) {
  if (args.includes('--json')) out({ type: 'thread.started', thread_id: sid });
  else process.stderr.write('OpenAI Codex v0.177.4\\n--------\\nsession id: ' + sid + '\\n--------\\n');
}
function broke(sid) { process.stderr.write('x'.repeat(5000) + '\\n'); missing(sid); }
function end(sid, result) { fs.writeFileSync(args[args.indexOf('-o') + 1], result); }
`, { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const root = path.join(tmp, 'ws');
fs.mkdirSync(root, { recursive: true });

const { Router } = await import('../src/router.mjs');
const { Workers, resumeRejected } = await import('../src/workers.mjs');
const { State, ensureHome } = await import('../src/config.mjs');
ensureHome();

const realTimeout = globalThis.setTimeout;
const sleep = (ms) => new Promise((r) => realTimeout(r, ms));
const until = async (cond, what, ms = 15_000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error(`等待超时：${what}`); await sleep(5); } };
/** 假时钟：被测代码的计时只在 tick 时往前走，和机器快慢无关；子进程照常真跑。 */
function fakeClock(ctx) {
  let now = 1000;
  const timers = new Set();
  const realClear = globalThis.clearTimeout;
  ctx.mock.method(performance, 'now', () => now);
  ctx.mock.method(globalThis, 'setTimeout', (fn, ms) => { const t = { at: now + ms, fn, ref: () => t, unref: () => t }; timers.add(t); return t; });
  ctx.mock.method(globalThis, 'clearTimeout', (t) => { if (!timers.delete(t)) realClear(t); });
  return { tick(ms) {
    const end = now + ms;
    for (let t; (t = [...timers].filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0]); ) { timers.delete(t); now = t.at; t.fn(); }
    now = end;
  } };
}
const both = (fn) => Promise.all(['claude', 'codex'].map(fn));
const callsOf = (id) => fs.readFileSync(callLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.task === id);
let n = 0;
const rigs = [];
// 断言失败时还挂着的假引擎：结束掉，否则这个文件一直退不出去
test.after(() => { for (const w of rigs) for (const id of [...w.procs.keys()]) w.kill(id); });

function rig({ limit = 60_000, worker = {} } = {}) {
  const file = path.join(tmp, `state-${++n}.json`);
  const cfg = { router: { tools: [], ackAfterSec: 999, timeoutSec: 30 }, feishu: { allowedOpenIds: ['owner'] }, autoUpdate: { enabled: false },
    worker: { workspaceRoot: root, defaultCwd: root, worktreeRoot: path.join(tmp, 'wts'), defaultEngine: 'claude', maxConcurrent: 100, maxPerProject: 20,
      timeoutMin: limit / 60_000, approvalTimeoutMin: 1, resultMaxChars: 6000, claudeArgs: [], codexArgs: [], progressMin: [], ...worker } };
  const state = new State(file);
  const done = []; // 报给 router 的任务结束
  const w = new Workers(cfg, state, (t, result) => done.push({ id: t.id, status: t.status, result }), () => {}, () => {}, () => {});
  rigs.push(w);
  const sent = [];
  const router = new Router(cfg, state, w, async (chatId, text, opts = {}) => { sent.push({ text, ...opts }); return `m${++n}`; });
  const start = (engine, prompt, extra = {}) => w.start({ chatId: 'c1', prompt, title: '标题', mode: 'read', engine, slug: `t${++n}`, ...extra });
  const ended = (t) => until(() => t.status !== 'running' && t.status !== 'queued', `${t.id} 结束`);
  const saved = (id) => JSON.parse(fs.readFileSync(file, 'utf8')).tasks[id];
  /** 跑完一个任务，再把它的会话弄丢。 */
  const lost = async (engine) => {
    const t = start(engine, '最初的指令');
    await ended(t);
    assert.equal(t.status, 'done');
    fs.rmSync(path.join(store, t.sessionId));
    t.anchor = `topic-${t.id}`;
    return { t, sid: t.sessionId };
  };
  return { w, state, router, done, sent, start, ended, saved, lost };
}

test('判断「会话接不上」：只认两个 CLI 实际给出的报错', () => {
  const codex = (why) => resumeRejected('codex', null, `WARNING: x\nError: thread/resume: thread/resume failed: ${why}\n`);
  assert.ok(codex('no rollout found for thread id 1 (code -32600)'));
  assert.ok(codex('failed to read thread: thread-store internal error: failed to read session metadata /x.jsonl: rollout at /x.jsonl is empty (code -32603)'));
  assert.ok(codex('session 1 is archived. Run `codex unarchive 1` to unarchive it first. (code -32600)'));
  assert.ok(!codex('error loading config'));
  assert.ok(!resumeRejected('codex', null, "error: unexpected argument '--bogus' found"));
  assert.ok(resumeRejected('claude', { startup_failure_reason: 'resume_target_not_found' }, ''));
  assert.ok(resumeRejected('claude', null, 'No conversation found with session ID: 1')); // 没有结果行的旧版
  assert.ok(resumeRejected('claude', { errors: ['Error: --resume requires a valid session ID or session title when used with --print.'] }, ''));
  assert.ok(!resumeRejected('claude', { errors: ['Error: other'] }, "error: unknown option '--bogus-flag'"));
});

test('会话不存在：同一个任务里开新会话重来并成功，带上交接内容和指令；只报一次结果，话题里说一句；坏会话号清掉，以后接新会话', () => both(async (engine) => {
  const r = rig();
  const { t, sid } = await r.lost(engine);
  const next = r.start(engine, '接着做第二步', { resume: t.id });
  next.anchor = t.anchor;
  await r.ended(next);
  const calls = callsOf(next.id);
  assert.deepEqual(calls.map((c) => c.old), [sid, '']);
  assert.ok(!calls[0].input.includes('[接续说明]'));
  const fresh = calls[1].input;
  for (const part of ['[接续说明]', '最初的指令', '完成：最初的指令', '[这次的指令]\n接着做第二步', '[工作区说明]', '[确认规则]']) assert.ok(fresh.includes(part), `${engine} 新会话的指令里有 ${part}`);
  assert.equal(fresh.split('接着做第二步').length, 2); // 指令和附加说明都只有一份
  assert.equal(fresh.split('[确认规则]').length, 2);
  assert.deepEqual(r.done.filter((d) => d.id === next.id), [{ id: next.id, status: 'done', result: '完成：接着做第二步' }]);
  assert.deepEqual(r.sent, [{ text: `↻ ${next.id} 原会话接不上，已换新会话并带上原任务的指令和上次的结果。`, replyTo: t.anchor }]);

  assert.ok(next.sessionId && next.sessionId !== sid);
  assert.deepEqual([r.saved(t.id).sessionId, r.saved(next.id).sessionId], [undefined, next.sessionId]);
  const third = r.start(engine, '第三步', { resume: next.id });
  await r.ended(third);
  assert.deepEqual([third.status, third.freshReason, callsOf(third.id).map((c) => c.old)], ['done', undefined, [next.sessionId]]);
}));

test('别的原因启动失败、已经开始干活之后失败：都不重试，原来的会话号留着', () => both(async (engine) => {
  const r = rig();
  const t = r.start(engine, '最初的指令');
  await r.ended(t);
  const sid = t.sessionId;
  for (const how of ['REFUSED', 'BROKE']) {
    const next = r.start(engine, how, { resume: t.id });
    await r.ended(next);
    assert.deepEqual([next.status, next.freshReason, callsOf(next.id).length], ['failed', undefined, 1], `${engine} ${how}`);
    assert.deepEqual([t.sessionId, next.sessionId], [sid, sid], `${engine} ${how}：没被报错里的会话号盖掉`);
  }
  assert.deepEqual(r.sent, []);
}));

test('只重试一次：新会话也失败就报失败，不留下坏会话号', () => both(async (engine) => {
  const r = rig();
  const { t } = await r.lost(engine);
  const next = r.start(engine, 'NOFRESH', { resume: t.id });
  await r.ended(next);
  await sleep(200);
  assert.deepEqual([next.status, callsOf(next.id).length, r.done.filter((d) => d.id === next.id).length], ['failed', 2, 1]);
  assert.deepEqual([t.sessionId, next.sessionId, r.w.procs.size, r.w.clocks.size], [undefined, undefined, 0, 0]);
}));

test('取消：重试期间取消能停掉新会话；报错之前就取消的不再重试；原来那次都回到待关闭', () => both(async (engine) => {
  const r = rig();
  const a = await r.lost(engine);
  const during = r.start(engine, 'HOLD', { resume: a.t.id });
  await until(() => during.sessionId && during.sessionId !== a.sid, '新会话起来了');
  assert.equal(r.w.cancel(during.id, 'c1'), true);
  await r.ended(during);
  assert.deepEqual([during.status, callsOf(during.id).length, a.t.closedAt], ['cancelled', 2, undefined]);

  const b = await r.lost(engine);
  const before = r.start(engine, 'SLOW', { resume: b.t.id });
  await until(() => callsOf(before.id).length, '续接的进程起来了');
  assert.equal(r.w.cancel(before.id, 'c1'), true);
  await r.ended(before);
  await sleep(200);
  assert.deepEqual([before.status, callsOf(before.id).length, b.t.closedAt], ['cancelled', 1, undefined]);
  assert.deepEqual([r.w.procs.size, r.w.clocks.size], [0, 0]);
}));

test('重试期间只占一个名额，总时长从最开始算、不重新计', async (ctx) => {
  const { tick } = fakeClock(ctx);
  const LIMIT = 60_000, BEFORE = 50_000; // 旧会话报错之前已经用掉的
  const cases = await both(async (engine) => { const r = rig({ limit: LIMIT, worker: { maxConcurrent: 1 } }); return { r, engine, t: (await r.lost(engine)).t }; });
  for (const c of cases) {
    c.next = c.r.start(c.engine, 'SLOW HOLD', { resume: c.t.id });
    c.waiting = c.r.start(c.engine, '排队的');
  }
  tick(BEFORE);
  assert.ok(cases.every(({ next }) => !next.freshReason), '还没换会话');
  await until(() => cases.every(({ next }) => next.freshReason && next.sessionId), '换了新会话');
  tick(LIMIT - BEFORE - 1);
  for (const { r, next, waiting } of cases) assert.deepEqual([next.status, next.timedOut, waiting.status, r.w.running().length, r.w.clocks.size], ['running', undefined, 'queued', 1, 1]);
  tick(1);
  for (const { next } of cases) assert.equal(next.timedOut, true, '没有从头计时');
  await both(async (engine) => {
    const { r, next, waiting } = cases.find((c) => c.engine === engine);
    await r.ended(next);
    assert.equal(next.status, 'timeout');
    await r.ended(waiting);
    assert.equal(waiting.status, 'done');
  });
});

test('换新会话时进程当场起不来：按没有启动收尾，不会卡在运行中', () => both(async (engine) => {
  const r = rig();
  const { t } = await r.lost(engine);
  const launch = r.w.launch.bind(r.w);
  let count = 0;
  r.w.launch = (o) => { if (++count === 2) throw new Error('起不来'); return launch(o); };
  const next = r.start(engine, '接着做', { resume: t.id });
  await r.ended(next);
  assert.deepEqual([next.status, next.startError, t.closedAt, r.w.procs.size, r.w.clocks.size], ['failed', '起不来', undefined, 0, 0]);
  assert.equal(r.done.filter((d) => d.id === next.id).length, 1);
}));

test('codex 的会话号不是 UUID：codex 会自己开一个没有上下文的新会话，所以启动前就换成带交接内容的新会话', async () => {
  const r = rig();
  const { t } = await r.lost('codex');
  t.sessionId = 'not-a-uuid';
  const next = r.start('codex', '接着做', { resume: t.id });
  assert.equal(next.freshReason, '原会话接不上');
  await r.ended(next);
  const calls = callsOf(next.id);
  assert.deepEqual([next.status, calls.length, calls[0].old, t.sessionId], ['done', 1, '', undefined]);
  assert.ok(calls[0].input.startsWith('[接续说明]') && calls[0].input.includes('[这次的指令]\n接着做'));
});

test('「是不是 owner 交代的」在换新会话、排队后才换的情况下都还在：落了盘，结束事件也带着', () => both(async (engine) => {
  for (const queue of [false, true]) {
    const r = rig(queue ? { worker: { maxConcurrent: 1 } } : {});
    r.state.data.bindings = { c1: root };
    const { t } = await r.lost(engine);
    const busy = queue ? r.start(engine, 'HOLD') : null;
    const outs = [`<task resume="${t.id}" title="接着">这次的指令</task>`, '<silent/>'];
    r.router.ask = async () => outs.shift();
    await r.router.enqueue('c1', '[用户消息]\n接着做', { msgId: 'u1', senderId: 'owner', owner: true });
    const next = Object.values(r.state.data.tasks).find((x) => x.resumeOf === t.id || x.pending?.resume === t.id);
    if (busy) { assert.equal(next.status, 'queued'); r.w.cancel(busy.id, 'c1'); }
    await r.ended(next);
    assert.deepEqual([next.status, next.freshReason, next.boss, r.saved(next.id).boss], ['done', '原会话接不上', true, true], `${engine} 排队=${queue}`);
    let ctx;
    r.router.enqueue = async (chatId, input, c) => { ctx = c; };
    await r.router.taskDone(next, '做完了');
    assert.deepEqual([ctx.kind, ctx.taskId, ctx.boss], ['done', next.id, true]);
  }
}));
