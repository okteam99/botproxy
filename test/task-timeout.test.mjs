// 任务总时长：等确认时停表，答复后从剩余时间接着计；会话号一出现就落盘，超时、取消、异常退出、bot 重启后都能续接。两种引擎都测。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-timeout-')));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
const argLog = path.join(tmp, 'args.log');
// 假的引擎，输出格式照真的来：claude 每个事件都带 session_id；codex 新开时第一个事件是 thread.started，续接时（不带 --json）只有正文。
// 指令里写 HOLD 挂住不结束，LINGER 收到终止信号后拖一会儿才退出，CRASH 异常退出，OTHER 让 claude 最后的结果行换一个会话号，否则正常结束。
const codexSid = (id) => '01a2d1f9-0bbf-7071-b2e6-' + id.replace(/\D/g, '').padStart(12, '0'); // codex 的会话号是 UUID
const common = `
const args = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const log = (engine) => require('node:fs').appendFileSync(${JSON.stringify(argLog)}, JSON.stringify({ engine, task: process.env.BOTPROXY_TASK_ID, args }) + '\\n');
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const ask = input.split('\\n')[0];
  if (ask.includes('LINGER')) process.on('SIGTERM', () => setTimeout(() => process.exit(), 1000));
  run(ask);
  if (ask.includes('HOLD')) setInterval(() => {}, 1000);
  else if (ask.includes('CRASH')) process.exitCode = 3;
  else end(ask);
});`;
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
if (process.argv.includes('--input-format') && process.argv.includes('--no-session-persistence')) process.exit(0); // MCP 探测
${common}
const r = args.indexOf('--resume');
const session_id = r < 0 ? 'claude-' + process.env.BOTPROXY_TASK_ID : args[r + 1];
function run() {
  log('claude');
  out({ type: 'system', subtype: 'init', session_id });
  out({ type: 'assistant', session_id, message: { usage: { input_tokens: 10, cache_read_input_tokens: 700 }, content: [{ type: 'text', text: '开始' }] } });
}
function end(ask) { out({ type: 'result', is_error: false, result: '做完了', session_id: ask.includes('OTHER') ? 'claude-final' : session_id }); }
`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node
${common}
function run() {
  log('codex');
  if (!args.includes('--json')) return;
  out({ type: 'thread.started', thread_id: (${codexSid})(process.env.BOTPROXY_TASK_ID) });
  out({ type: 'item.completed', item: { type: 'mcp_tool_call', arguments: { thread_id: 'omt_not_a_session' } } });
}
function end() { process.stdout.write('{"type":"thread.started","thread_id":"quoted-in-the-answer"}\\n'); }
`, { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const root = path.join(tmp, 'ws');
fs.mkdirSync(root, { recursive: true });

const { Workers, countdown } = await import('../src/workers.mjs');
const { State, ensureHome } = await import('../src/config.mjs');
ensureHome();

const realTimeout = globalThis.setTimeout; // 换上假时钟之后，等子进程仍然用真的
const sleep = (ms) => new Promise((r) => realTimeout(r, ms));
const until = async (cond, what, ms = 60_000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error(`等待超时：${what}`); await sleep(5); } };
/** 假时钟：被测代码的计时只在 tick 时往前走，和机器快慢无关；子进程照常真跑，用 until 等它真实的输出和退出。 */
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
const ENGINES = ['claude', 'codex'];
const minutes = (ms) => ms / 60_000;
let n = 0;
const rigs = [];
// 断言失败时还挂着的假引擎：结束掉，否则这个文件一直退不出去
test.after(() => { for (const w of rigs) for (const id of [...w.procs.keys()]) w.kill(id); });

/** 一套独立的状态文件和 Workers；limit、approval 是任务总时长和确认请求的上限（毫秒）。 */
function rig({ limit = 60_000, approval = 60_000, file = path.join(tmp, `state-${++n}.json`) } = {}) {
  const w = new Workers({ worker: { workspaceRoot: root, defaultCwd: root, worktreeRoot: path.join(tmp, 'wts'), defaultEngine: 'claude', maxConcurrent: 100, maxPerProject: 20,
    timeoutMin: minutes(limit), approvalTimeoutMin: minutes(approval), resultMaxChars: 6000, claudeArgs: [], codexArgs: [], progressMin: [] } },
  new State(file), () => {}, () => {}, () => {}, () => {});
  rigs.push(w);
  const start = (engine, prompt, extra = {}) => w.start({ chatId: 'c1', prompt, title: prompt, mode: 'read', engine, slug: `t${++n}`, ...extra });
  const saved = (id) => JSON.parse(fs.readFileSync(file, 'utf8')).tasks[id];
  const ended = (t) => until(() => t.status !== 'running', `${t.id} 结束`);
  const stop = async (t) => { w.cancel(t.id, 'c1'); await ended(t); };
  return { w, file, start, saved, ended, stop };
}
const argsOf = (id) => fs.readFileSync(argLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.task === id)?.args;
/** 这次启动接的是哪个会话（没接为 undefined）。 */
const resumedFrom = (engine, id) => { const a = argsOf(id); const i = a.indexOf(engine === 'claude' ? '--resume' : 'resume'); return i < 0 ? undefined : a[i + 1]; };

// ---------- 暂停计时 ----------
test('倒计时：暂停后不触发，恢复后只计剩余时间；重复暂停 / 恢复不出错；clear 之后再恢复也不触发', (ctx) => {
  const clock = fakeClock(ctx);
  let fired = 0;
  const c = countdown(300, () => { fired++; });
  clock.tick(120);
  c.pause(); c.pause();
  clock.tick(450);
  assert.equal(fired, 0);
  c.resume(); c.resume();
  clock.tick(179);
  assert.equal(fired, 0, '剩余时间没有少给');
  clock.tick(1);
  assert.equal(fired, 1, '没有从头计');
  c.resume();
  clock.tick(350);
  assert.equal(fired, 1);

  const d = countdown(60, () => { fired++; });
  d.pause(); d.clear(); d.resume();
  clock.tick(150);
  assert.equal(fired, 1);
});

test('等确认期间不会超时；同意、拒绝、过期之后都从剩余时间接着计（claude 和 codex）', async (ctx) => {
  const clock = fakeClock(ctx);
  const LIMIT = 60_000, RAN = 36_000, WAIT = LIMIT * 2; // 光等确认就超过了总时长上限
  const cases = ENGINES.flatMap((engine) => ['allow', 'deny', 'expire'].map((outcome) => {
    const r = rig({ limit: LIMIT, approval: outcome === 'expire' ? WAIT : WAIT * 10 });
    return { r, outcome, t: r.start(engine, 'HOLD'), name: `${engine} ${outcome}` };
  }));
  const running = (when) => { for (const { t, name } of cases) assert.deepEqual([t.status, t.timedOut], ['running', undefined], `${name}：${when}`); };
  await until(() => cases.every(({ t }) => t.sessionId), '进程都起来了');
  clock.tick(RAN);
  for (const c of cases) c.answer = c.r.w.requestApproval(c.t, '要推送到远端').promise;
  clock.tick(WAIT - 1);
  running('等确认时没有超时');
  for (const { r } of cases) assert.equal(r.w.pendingApprovals('c1').length, 1);
  clock.tick(1); // expire 的几条在这一刻过期，其余的这时答复
  for (const { r, outcome } of cases) {
    const [a] = r.w.pendingApprovals('c1');
    assert.equal(Boolean(a), outcome !== 'expire');
    if (a) r.w.decide(a.req, outcome === 'allow');
  }
  for (const { answer, outcome, name } of cases) assert.equal((await answer).allow, outcome === 'allow', name);
  clock.tick(LIMIT - RAN - 1);
  running('剩余时间没有少给');
  clock.tick(1);
  for (const { t, name } of cases) assert.equal(t.timedOut, true, `${name}：没有从头计`);
  await Promise.all(cases.map(({ r, t }) => r.ended(t)));
  for (const { r, t, name } of cases) assert.deepEqual([t.status, r.w.clocks.size], ['timeout', 0], name);
});

test('同时等着几条确认：全部有了结果才接着计时', async (ctx) => {
  const clock = fakeClock(ctx);
  const LIMIT = 600;
  const r = rig({ limit: LIMIT });
  const t = r.start('claude', 'HOLD');
  await until(() => t.sessionId, '进程起来了');
  r.w.requestApproval(t, '要推送');
  r.w.requestApproval(t, '要发布');
  const [a, b] = r.w.pendingApprovals('c1');
  r.w.decide(a.req, true);
  clock.tick(LIMIT + 300);
  assert.deepEqual([t.status, t.timedOut], ['running', undefined]); // 还有一条在等：仍然停表
  r.w.decide(b.req, false);
  clock.tick(LIMIT);
  await r.ended(t);
  assert.equal(t.status, 'timeout');
});

test('等确认时任务被取消：计时器清干净，之后到的答复也不会让它再触发', async (ctx) => {
  const clock = fakeClock(ctx);
  const LIMIT = 400;
  const r = rig({ limit: LIMIT });
  const tasks = ENGINES.map((e) => r.start(e, 'HOLD LINGER'));
  const clocks = tasks.map((t) => r.w.clocks.get(t.id));
  const waits = tasks.map((t) => r.w.requestApproval(t, '要推送').promise);
  const late = r.w.pendingApprovals('c1')[0];
  await until(() => tasks.every((t) => t.sessionId), '进程都起来了');
  for (const t of tasks) assert.equal(r.w.cancel(t.id, 'c1'), true);
  r.w.decide(late.req, true); // 已经取消、进程还没退出时答复才到
  clock.tick(LIMIT + 200); // 退出拖得比总时长上限还久，也没有再触发
  assert.deepEqual(tasks.map((t) => [t.status, t.timedOut]), [['running', undefined], ['running', undefined]]);
  await Promise.all(tasks.map(r.ended));
  assert.equal((await waits[1]).allow, false); // 没答复的那条随任务作废
  assert.deepEqual([r.w.clocks.size, r.w.approvals.size], [0, 0]);
  for (const c of clocks) c.resume();
  clock.tick(LIMIT + 200);
  for (const t of tasks) assert.deepEqual([t.status, t.timedOut], ['cancelled', undefined]);
});

// ---------- 会话号 ----------
test('没有结果行就超时 / 被取消 / 异常退出：会话号在运行中已经落盘，续接时接上同一个会话（claude 和 codex）', async (ctx) => {
  const clock = fakeClock(ctx);
  const LIMIT = 1200;
  let holding = 0; // 会话号都落盘之后才到点
  const one = async (engine, how) => {
    const r = rig({ limit: how === 'timeout' ? LIMIT : 60_000 });
    const t = r.start(engine, how === 'failed' ? 'CRASH' : 'HOLD');
    const sid = engine === 'codex' ? codexSid(t.id) : `claude-${t.id}`;
    if (how !== 'failed') {
      await until(() => r.saved(t.id).sessionId, '会话号落盘');
      assert.deepEqual([t.status, r.saved(t.id).sessionId], ['running', sid]);
      if (how === 'cancelled') r.w.cancel(t.id, 'c1');
      else if (++holding === ENGINES.length) clock.tick(LIMIT);
    }
    await r.ended(t);
    assert.deepEqual([t.status, t.sessionId, r.saved(t.id).sessionId], [how, sid, sid]);
    const next = r.start(engine, '接着做', { resume: t.id });
    await r.ended(next);
    assert.deepEqual([resumedFrom(engine, next.id), next.freshReason, next.status, next.sessionId], [sid, undefined, 'done', sid]);
  };
  await Promise.all(ENGINES.flatMap((e) => ['timeout', 'cancelled', 'failed'].map((h) => one(e, h))));
});

test('bot 重启打断的任务：从状态文件里恢复会话号接着做；续接的那次还没输出就又被打断，也还能接（claude 和 codex）', async () => {
  await Promise.all(ENGINES.map(async (engine) => {
    const r1 = rig();
    const t = r1.start(engine, 'HOLD');
    const sid = engine === 'codex' ? codexSid(t.id) : `claude-${t.id}`;
    await until(() => r1.saved(t.id).sessionId, '会话号落盘');
    const copy = path.join(tmp, `restart-${engine}.json`);
    fs.copyFileSync(r1.file, copy); // 重启时磁盘上的样子
    await r1.stop(t);

    const r2 = rig({ file: copy });
    assert.deepEqual([r2.w.state.data.tasks[t.id].status, r2.w.state.data.tasks[t.id].sessionId], ['lost', sid]);
    const again = r2.start(engine, 'HOLD', { resume: t.id });
    assert.equal(r2.saved(again.id).sessionId, sid); // 一启动就记着，不等输出
    const copy2 = path.join(tmp, `restart2-${engine}.json`);
    fs.copyFileSync(copy, copy2);
    await r2.stop(again);

    const r3 = rig({ file: copy2 });
    const last = r3.start(engine, '接着做', { resume: again.id });
    await r3.ended(last);
    assert.deepEqual([resumedFrom(engine, last.id), last.status, last.sessionId], [sid, 'done', sid]);
  }));
});

test('最后结果行里的会话号不同时以它为准；上下文大小在运行中就记着', async () => {
  const r = rig();
  const t = r.start('claude', 'OTHER');
  await r.ended(t);
  assert.deepEqual([t.status, t.sessionId, r.saved(t.id).sessionId], ['done', 'claude-final', 'claude-final']);
  const h = r.start('claude', 'HOLD');
  await until(() => h.contextTokens, '记下上下文大小');
  assert.deepEqual([h.status, h.contextTokens], ['running', 710]);
  await r.stop(h);
});
