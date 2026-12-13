// router 提速：耗时记录、用户消息优先与合并、流式回复、常驻进程、会话过长换新、<merge>、确认处理层的接线、进度直发、不带工具的提示词。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-speed-'));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
// 假的 claude：认 --help、单轮（json / stream-json）和常驻（--input-format stream-json）三种用法，按输入里的关键字决定行为
const bin = path.join(tmp, 'bin');
const callLog = path.join(tmp, 'calls.log');
process.env.FAKE_CLAUDE_LOG = callLog;
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('  --system-prompt-snapshot <on|off>'); process.exit(0); }
const val = (f) => { const i = args.indexOf(f); return i < 0 ? '' : args[i + 1]; };
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sid = val('--resume') || val('--session-id') || 'sid-x';
const fmt = val('--output-format');
async function answer(input) {
  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ pid: process.pid, args, input }) + '\\n');
  if (val('--resume') === '00000000-0000-0000-0000-00000000dead') { process.stderr.write('No conversation found with session ID'); process.exit(1); }
  if (input.includes('CRASH')) process.exit(3);
  if (input.includes('HANG')) { setInterval(() => {}, 1000); return new Promise(() => {}); }
  const m = input.match(/SAY\\[([\\s\\S]*?)\\]END/);
  const script = input.includes('交接摘要') ? '<summary>之前在聊登录功能，用户要求以后都用中文</summary>' : m ? m[1] : '<reply>答:' + (input.split('\\n')[1] || '') + '</reply>';
  const text = script.replaceAll('|PAUSE|', '');
  if (fmt === 'json') return out({ type: 'result', is_error: false, result: text, session_id: sid });
  out({ type: 'system', subtype: 'init', session_id: sid });
  out({ type: 'stream_event', event: { type: 'message_start' } });
  const parts = script.split('|PAUSE|');
  for (const [i, part] of parts.entries()) {
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: part } } });
    if (i < parts.length - 1) await sleep(150);
  }
  if (input.includes('DIEMID')) process.exit(4);
  out({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  out({ type: 'result', is_error: false, result: text, session_id: sid, usage: { input_tokens: input.includes('BIGCTX') ? 500000 : 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 5 } });
}
if (val('--input-format') === 'stream-json') {
  let buf = ''; let chain = Promise.resolve();
  process.stdin.on('data', (d) => { buf += d; const ls = buf.split('\\n'); buf = ls.pop(); for (const l of ls) if (l.trim()) chain = chain.then(() => answer(JSON.parse(l).message.content)); });
  process.stdin.on('end', () => chain.then(() => process.exit(0)));
} else {
  let input = '';
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', () => answer(input).then(() => process.exit(0)));
}
`, { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const root = path.join(tmp, 'ws');
fs.mkdirSync(path.join(root, 'proj'), { recursive: true });

const { Router, features, toolArgs, mergeInputs } = await import('../src/router.mjs');
const { Workers } = await import('../src/workers.mjs');
const { DEFAULT_CONFIG, ensureHome, HOME } = await import('../src/config.mjs');
const { parseRouterOutput, replyStreamer } = await import('../src/parse.mjs');
const { ClaudeSession, runClaudeStream } = await import('../src/claude-proc.mjs');
const { parseProgress, progressInput } = await import('../src/observer.mjs');
ensureHome();

const calls = () => (fs.existsSync(callLog) ? fs.readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 5000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('等待超时'); await sleep(10); } };

function makeCfg(over = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.feishu.allowedOpenIds = ['owner'];
  cfg.worker.workspaceRoot = root;
  cfg.router.ackAfterSec = 999;
  cfg.router.timeoutSec = 5;
  cfg.router.debounceMs = 0; // 用户消息先等一等另有测试（debounce.test.mjs）
  Object.assign(cfg.router, over.router || {});
  Object.assign(cfg.worker, over.worker || {});
  return cfg;
}

/** raws：给了就把 router.ask 换成假的（每轮按顺序取一个输出，函数则调用它）；不给就走真的进程（假 claude）。 */
function setup({ raws, cfg = makeCfg(), tasks = {}, bound = true } = {}) {
  const state = { data: { sessions: {}, tasks, bindings: bound ? { c1: path.join(root, 'proj') } : {}, anchors: {}, inbox: [], pendingStarts: [], lookups: {}, sent: {} }, save() {} };
  const decided = [];
  const workers = {
    lookupCfg: { maxChain: 3 }, recent: (chatId) => Object.values(state.data.tasks).filter((t) => t.chatId === chatId), pendingApprovals: () => [],
    decide: (req, allow) => { decided.push({ req, allow }); return { req, taskId: 't1', tool: 'Bash', input: { command: 'git push' } }; },
    cancel: () => false, markAsked() {}, lookupsRunning: () => [], startLookup: (l) => ({ ...l, startedAt: Date.now() }),
    start: (t) => ({ id: t.slug || 'task-1', title: t.title, engine: 'claude', mode: t.mode, project: '/p' }),
  };
  const sent = [];
  const events = [];
  let seq = 0;
  const send = async (chatId, text, opts = {}) => { sent.push({ text, ...opts }); events.push(`send:${text}`); return `m${++seq}`; };
  const router = new Router(cfg, state, workers, send);
  const asked = [];
  if (raws) {
    const queue = [].concat(raws);
    router.ask = async (chatId, input, io) => { asked.push(input); const r = queue.shift() ?? '<silent/>'; return typeof r === 'function' ? r(input, io) : r; };
  }
  return { router, state, sent, asked, events, workers, decided, cfg };
}

/** 截获日志里的 turn-timing 行。 */
async function withTimings(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => { if (a[1] === 'turn-timing') lines.push(JSON.parse(a[2])); };
  try { await fn(lines); } finally { console.log = orig; }
  return lines;
}

// ---------- 0. 耗时记录 ----------
test('每一轮记一行耗时：输入类型、排队、首个输出、生成、执行与发送、到第一条回复', async () => {
  const { router } = setup({ cfg: makeCfg({ router: { persistent: { enabled: false } } }) });
  const lines = await withTimings(async () => {
    await router.enqueue('c1', '[用户消息]\n你好', { msgId: 'u1', owner: true });
    await router.enqueue('c1', '[任务结束 id=x]', { kind: 'done' });
  });
  await router.drain();
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((l) => [l.kind, l.mode, l.n]), [['user', 'spawn', 1], ['done', 'spawn', 1]]);
  for (const k of ['waitMs', 'firstMs', 'genMs', 'askMs', 'applyMs', 'replyMs', 'totalMs', 'ctx', 'inChars', 'outChars']) assert.equal(typeof lines[0][k], 'number', k);
  assert.ok(lines[0].replyMs <= lines[0].totalMs && lines[0].askMs <= lines[0].totalMs);
  // 开关：router.timing = false 时不记
  const off = setup({ raws: ['<reply>嗯</reply>'], cfg: makeCfg({ router: { timing: false } }) });
  assert.equal((await withTimings(() => off.router.enqueue('c1', '[用户消息]\nx', {}))).length, 0);
});

// ---------- 5. 用户消息优先、连发合并 ----------
test('用户消息排到还没开始处理的任务事件前面；正在处理的那一轮不受影响', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { router, asked, state } = setup({ raws: [async () => { await gate; return '<silent/>'; }] });
  const all = [
    router.enqueue('c1', '[任务结束 id=a]', { kind: 'done' }),
    router.enqueue('c1', '[查询结果 id=Q1]', { kind: 'lookup' }),
    router.enqueue('c1', '[任务结束 id=b]', { kind: 'done' }),
    router.enqueue('c1', '[用户消息]\n先看我', { msgId: 'u1', owner: true }),
  ];
  assert.equal(router.inflight, 4);
  assert.equal(state.data.inbox.length, 4); // 先落盘：四条都在磁盘上
  release();
  await Promise.all(all);
  assert.deepEqual(asked.map((a) => a.split('\n\n【当前项目】')[0]), ['[任务结束 id=a]', '[用户消息]\n先看我', '[查询结果 id=Q1]', '[任务结束 id=b]']);
  assert.deepEqual(state.data.inbox, []);
  assert.equal(router.inflight, 0);
});

test('router.userFirst = false：严格按到达顺序', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { router, asked } = setup({ raws: [async () => { await gate; return '<silent/>'; }], cfg: makeCfg({ router: { userFirst: false } }) });
  router.enqueue('c1', '[任务结束 id=a]', { kind: 'done' });
  router.enqueue('c1', '[任务结束 id=b]', { kind: 'done' });
  const last = router.enqueue('c1', '[用户消息]\n我', { msgId: 'u1', owner: true });
  release();
  await last;
  assert.deepEqual(asked.map((a) => a.split('\n')[0]), ['[任务结束 id=a]', '[任务结束 id=b]', '[用户消息]']);
});

test('处理一轮期间用户连发的几条合成一轮：每条保留消息 id，回复引用最后一条；提问人和 owner 不混', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { router, asked, sent, state } = setup({ raws: [async () => { await gate; return '<reply>一</reply>'; }, '<reply>二</reply>', '<reply>三</reply>', '<reply>四</reply>'] });
  const p = [
    router.enqueue('c1', '[用户消息]\n第一句', { msgId: 'u1', senderId: 'owner', owner: true, mentions: [{ id: 'a', name: '小王' }] }),
    router.enqueue('c1', '[用户消息]\n第二句', { msgId: 'u2', senderId: 'owner', owner: true, mentions: [{ id: 'a', name: '小王' }] }),
    router.enqueue('c1', '[用户消息]\n第三句', { msgId: 'u3', senderId: 'owner', owner: true, mentions: [{ id: 'b', name: '小李' }] }),
    router.enqueue('c1', '[提问人 小王说]\n我也问', { msgId: 'u4', senderId: 'guest1', guest: true }),
    router.enqueue('c1', '[用户消息]\n第四句', { msgId: 'u5', senderId: 'owner', owner: true }),
  ];
  assert.equal(state.data.inbox.length, 5);
  release();
  await Promise.all(p);
  assert.equal(asked.length, 4); // u1 | u2+u3 | u4（提问人）| u5
  assert.match(asked[1], /^\[用户连发了 2 条消息[^\n]*\]\n（第 1 条）\[用户消息\]\n第二句\n\n（第 2 条）\[用户消息\]\n第三句/);
  assert.match(asked[2], /^\[提问人 小王说\]\n我也问/);
  assert.match(asked[3], /^\[用户消息\]\n第四句/);
  assert.deepEqual(sent.map((m) => [m.text, m.replyTo]), [['一', 'u1'], ['二', 'u3'], ['三', 'u4'], ['四', 'u5']]);
  assert.deepEqual(state.data.inbox, []);
  const merged = mergeInputs([{ input: 'a', ctx: { msgId: 'u2', mentions: [{ id: 'a' }] } }, { input: 'b', ctx: { msgId: 'u3', owner: true, mentions: [{ id: 'a' }, { id: 'b' }] } }]);
  assert.deepEqual(merged.ctx.msgIds, ['u2', 'u3']);
  assert.equal(merged.ctx.msgId, 'u3');
  assert.deepEqual(merged.ctx.mentions.map((m) => m.id), ['a', 'b']);
});

test('不合并的情况：router.coalesce = false；不同话题；任务事件', async () => {
  for (const [over, ctxs, turns] of [
    [{ coalesce: false }, [{ msgId: 'u1', owner: true }, { msgId: 'u2', owner: true }], 3],
    [{}, [{ msgId: 'u1', owner: true }, { msgId: 'u2', owner: true, replyTo: 'root9' }], 3],
    [{}, [{ kind: 'done' }, { kind: 'done' }], 3],
    [{}, [{ msgId: 'u1', owner: true, kind: 'thread', taskId: 't1' }, { msgId: 'u2', owner: true, kind: 'thread', taskId: 't1' }], 2],
  ]) {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { router, asked } = setup({ raws: [async () => { await gate; return '<silent/>'; }], cfg: makeCfg({ router: over }) });
    const p = [router.enqueue('c1', '[用户消息]\n占位', { msgId: 'u0', owner: true }), ...ctxs.map((c, i) => router.enqueue('c1', `[输入 ${i}]`, c))];
    release();
    await Promise.all(p);
    assert.equal(asked.length, turns, JSON.stringify([over, ctxs]));
  }
});

test('重启：没处理完的输入从磁盘重放（含被合并的每一条）；退出时排队中的留在磁盘上', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const a = setup({ raws: [async () => { await gate; return '<reply>一</reply>'; }] });
  const first = a.router.enqueue('c1', '[用户消息]\n甲', { msgId: 'u1', owner: true });
  a.router.enqueue('c1', '[用户消息]\n乙', { msgId: 'u2', owner: true });
  a.router.enqueue('c1', '[用户消息]\n丙', { msgId: 'u3', owner: true });
  const draining = a.router.drain(); // 退出：正在处理的做完，排队的不再开始
  release();
  await first;
  await draining;
  assert.equal(a.asked.length, 1);
  assert.deepEqual(a.state.data.inbox.map((x) => x.ctx.msgId), ['u2', 'u3']);
  assert.equal(a.router.inflight, 0);
  // 新进程：重放
  const b = setup({ raws: ['<reply>补乙</reply>', '<reply>补丙</reply>'] });
  b.state.data.inbox = a.state.data.inbox;
  await b.router.recover();
  await until(() => b.state.data.inbox.length === 0);
  assert.ok(b.asked.length >= 1 && b.asked.length <= 2);
  assert.match(b.asked.join('\n'), /重启前没处理完[\s\S]*乙[\s\S]*丙/);
  assert.equal(b.sent.at(-1).replyTo, 'u3');
  assert.deepEqual(b.state.data.inbox, []);
});

// ---------- 7. 流式：回复尽早发出 ----------
test('replyStreamer：只认写完的顶层 <reply>，任务指令里的 <reply> 字样不算', () => {
  const s = replyStreamer();
  const src = '<reply>甲</reply><task slug="x">做 <reply>不是回复</reply> 完</task><deny req="r1"/><reply>\n 乙 </reply><merge task="t"/><reply>  </reply><reply>丙';
  const got = [];
  for (const ch of src) got.push(...s.push(ch));
  assert.deepEqual(got, ['甲', '乙']);
  assert.deepEqual(s.push('</reply>'), ['丙']);
  assert.equal(s.text, src + '</reply>');
  assert.deepEqual(replyStreamer().push('没有标签的文字'), []);
});

test('一个 <reply> 写完就发，不等整轮结束；同一条不发两次；只有第一条引用用户消息', async () => {
  const { router, sent, events, state } = setup({ cfg: makeCfg({ router: { persistent: { enabled: false } } }) });
  const ask = router.ask.bind(router);
  router.ask = async (...a) => { const r = await ask(...a); events.push('ask-done'); return r; };
  await router.enqueue('c1', '[用户消息]\nSAY[<reply>先回一句</reply>|PAUSE|<reply>第二句</reply>|PAUSE|<task slug="do-it" mode="read" cwd="/p" title="做事">指令里有 <reply>别发</reply></task>]END', { msgId: 'u1', senderId: 'owner', owner: true });
  await router.drain();
  assert.ok(events.indexOf('send:先回一句') < events.indexOf('ask-done'), events.join(' | '));
  assert.ok(events.indexOf('send:第二句') < events.indexOf('ask-done'));
  assert.deepEqual(sent.slice(0, 2), [{ text: '先回一句', replyTo: 'u1', quote: true }, { text: '第二句', replyTo: null }]);
  assert.equal(sent.filter((m) => m.text === '先回一句' || m.text === '第二句').length, 2); // 没有重复
  assert.match(sent[2].text, /^▶ do-it/); // 其余标签在轮次结束后执行
  assert.ok(!sent.some((m) => m.text === '别发'));
  assert.ok(state.data.sessions.c1);
});

test('流式：任务话题里的用户消息、任务结束的通知也提前发，去向不变', async () => {
  const tasks = { t1: { id: 't1', title: '任务', anchor: 'a1', chatId: 'c1', owner: 'owner', status: 'done' } };
  const cfg = makeCfg({ router: { persistent: { enabled: false } } });
  const th = setup({ cfg, tasks });
  await th.router.enqueue('c1', '[用户在任务 t1 的话题里说]\nSAY[<reply>话题里答</reply>|PAUSE|<silent/>]END', { taskId: 't1', kind: 'thread', msgId: 'u1', owner: true });
  assert.deepEqual(th.sent, [{ text: '话题里答', replyTo: 'a1' }]);
  const done = setup({ cfg, tasks });
  await done.router.enqueue('c1', '[任务结束 id=t1]\nSAY[<reply>做完了</reply>|PAUSE|<waiting task="t1">要不要合并</waiting>]END', { taskId: 't1', kind: 'done' });
  assert.deepEqual(done.sent, [{ text: '【t1 任务】\n做完了', mention: 'owner' }, { text: '做完了', replyTo: 'a1' }]);
  assert.equal(tasks.t1.waiting, '要不要合并');
  await th.router.drain(); await done.router.drain();
});

test('流式：要记规则的一轮不提前发（「记为规则」和回复并成一条）；没有标签的输出照旧整段当回复', async () => {
  const cfg = makeCfg({ router: { persistent: { enabled: false } } });
  const a = setup({ cfg });
  await a.router.enqueue('c1', '[用户消息]\nSAY[<remember>以后都用中文</remember><reply>好的</reply>]END', { msgId: 'u1', senderId: 'owner', owner: true });
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0].text, /记为规则 #1[\s\S]*好的$/);
  assert.equal(a.sent[0].replyTo, 'u1');
  const b = setup({ cfg });
  await b.router.enqueue('c1', '[用户消息]\nSAY[直接说话没有标签]END', { msgId: 'u1', owner: true });
  assert.deepEqual(b.sent, [{ text: '直接说话没有标签', replyTo: 'u1', quote: true }]);
  await a.router.drain(); await b.router.drain();
});

test('router.streamReplies = false：退回旧的调用方式（整段 JSON），回复在轮次结束后一起发', async () => {
  const { router, sent } = setup({ cfg: makeCfg({ router: { streamReplies: false, persistent: { enabled: false } } }) });
  const n = calls().length;
  const lines = await withTimings(() => router.enqueue('c1', '[用户消息]\nSAY[<reply>甲</reply>|PAUSE|<reply>乙</reply>]END', { msgId: 'u1', owner: true }));
  assert.deepEqual(sent, [{ text: '甲\n\n乙', replyTo: 'u1', quote: true }]);
  const c = calls().slice(n).at(-1);
  assert.equal(c.args[c.args.indexOf('--output-format') + 1], 'json');
  assert.equal(lines[0].mode, 'spawn-json');
});

test('进程中途死掉：已经发出去的回复不重发，也不重做这一轮；什么都没发时报错', async () => {
  const cfg = makeCfg({ router: { persistent: { enabled: false } } });
  const a = setup({ cfg });
  await a.router.enqueue('c1', '[用户消息]\nDIEMID SAY[<reply>先回一句</reply><cancel id="zz"/><task slug="x" title="半截">没写完]END', { msgId: 'u1', owner: true });
  assert.deepEqual(a.sent.map((m) => m.text), ['先回一句', 'zz 不在运行，无法取消']); // 完整的标签照常执行，半截的任务丢掉
  const b = setup({ cfg });
  await b.router.enqueue('c1', '[用户消息]\nCRASH', { msgId: 'u1', owner: true });
  assert.equal(b.sent.length, 1);
  assert.match(b.sent[0].text, /^router 出错：/);
});

// ---------- 6. 常驻进程 ----------
const persistCfg = (p = {}, r = {}) => makeCfg({ router: { ...r, persistent: { enabled: true, idleMin: 10, maxFailures: 2, cooldownMin: 30, stallSec: 120, ...p } } });

test('常驻：同一个进程接多轮，会话记下来；参数带 stream-json 输入、提示词文件、快照关闭', async () => {
  const { router, sent, state } = setup({ cfg: persistCfg() });
  const n = calls().length;
  const lines = await withTimings(async () => {
    await router.enqueue('c1', '[用户消息]\n一', { msgId: 'u1', owner: true });
    await router.enqueue('c1', '[用户消息]\n二', { msgId: 'u2', owner: true });
    await router.enqueue('c1', '[用户消息]\n三', { msgId: 'u3', owner: true });
  });
  const cs = calls().slice(n);
  assert.equal(cs.length, 3);
  assert.equal(new Set(cs.map((c) => c.pid)).size, 1); // 只起了一个进程
  assert.deepEqual(sent.map((m) => m.text), ['答:一', '答:二', '答:三']);
  assert.deepEqual(lines.map((l) => l.mode), ['persistent-start', 'persistent', 'persistent']);
  const { args } = cs[0];
  assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
  assert.equal(args[args.indexOf('--tools') + 1], ''); // 缺省不带任何工具
  assert.equal(args[args.indexOf('--system-prompt-snapshot') + 1], 'off');
  assert.equal(args[args.indexOf('--session-id') + 1], state.data.sessions.c1);
  assert.match(fs.readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8'), /你没有任何工具/);
  assert.equal(router.procs.size, 1);
  const pid = router.procs.get('c1').session.pid;
  await router.drain(); // 退出时收尾
  assert.equal(router.procs.size, 0);
  assert.throws(() => process.kill(pid, 0));
});

test('常驻：进程崩溃时当场退回单轮进程，用户照样收到回复；下一轮重新起常驻进程并 --resume 原会话', async () => {
  const { router, sent, state } = setup({ cfg: persistCfg({ maxFailures: 5 }) });
  await router.enqueue('c1', '[用户消息]\n一', { msgId: 'u1', owner: true });
  const sid = state.data.sessions.c1;
  const pid1 = router.procs.get('c1').session.pid;
  process.kill(pid1, 'SIGKILL'); // 空闲时被杀
  await until(() => router.procs.size === 0);
  const n = calls().length;
  await router.enqueue('c1', '[用户消息]\n二', { msgId: 'u2', owner: true });
  let cs = calls().slice(n);
  assert.equal(cs.length, 1);
  assert.notEqual(cs[0].pid, pid1);
  assert.equal(cs[0].args[cs[0].args.indexOf('--resume') + 1], sid); // 接上原会话
  assert.ok(cs[0].args.includes('--input-format'));
  // 一轮当中崩溃：这一轮改用单轮进程重做
  const m = calls().length;
  const lines = await withTimings(() => router.enqueue('c1', '[用户消息]\nCRASH 之后还能答吗', { msgId: 'u3', owner: true }));
  cs = calls().slice(m);
  assert.equal(sent.at(-1).text.startsWith('router 出错'), true); // 单轮进程收到同样的 CRASH 也崩，才报错
  assert.ok(cs.length >= 2 && cs.some((c) => !c.args.includes('--input-format')));
  assert.equal(lines[0].mode, 'failed');
  // 之后恢复正常
  await router.enqueue('c1', '[用户消息]\n四', { msgId: 'u4', owner: true });
  assert.equal(sent.at(-1).text, '答:四');
  await router.drain();
});

test('常驻：卡死（没有任何输出）按超时处理并退回单轮；连续失败到上限后这个群退回单轮一段时间，之后再试', async () => {
  const cfg = persistCfg({ maxFailures: 2, cooldownMin: 30, stallSec: 0.3 });
  const { router, sent } = setup({ cfg });
  // 两轮都卡死：常驻进程 0.3 秒没输出被判卡死；单轮进程重做同样卡住，等到 router 超时
  cfg.router.timeoutSec = 0.6;
  await router.enqueue('c1', '[用户消息]\nHANG', { msgId: 'u1', owner: true });
  await router.enqueue('c1', '[用户消息]\nHANG', { msgId: 'u2', owner: true });
  assert.deepEqual(sent.map((m) => /超时/.test(m.text)), [true, true]);
  assert.equal(router.persistOk('c1'), false); // 已退回单轮方式
  cfg.router.timeoutSec = 5;
  const n = calls().length;
  const lines = await withTimings(() => router.enqueue('c1', '[用户消息]\n好了吗', { msgId: 'u3', owner: true }));
  assert.equal(sent.at(-1).text, '答:好了吗');
  assert.equal(lines[0].mode, 'spawn');
  assert.ok(!calls().slice(n)[0].args.includes('--input-format'));
  assert.equal(router.procs.size, 0);
  // 冷却期过了：重新用常驻方式
  router.persistFails.get('c1').until = Date.now() - 1;
  const again = await withTimings(() => router.enqueue('c1', '[用户消息]\n再来', { msgId: 'u4', owner: true }));
  assert.equal(again[0].mode, 'persistent-start');
  await router.drain();
});

test('常驻：会话不存在（--resume 失败）时退回单轮并换新会话；提示词或绑定的项目变了就重启进程；/new 收掉进程', async () => {
  const { router, sent, state } = setup({ cfg: persistCfg({ maxFailures: 5 }) });
  state.data.sessions.c1 = '00000000-0000-0000-0000-00000000dead';
  await router.enqueue('c1', '[用户消息]\n一', { msgId: 'u1', owner: true });
  assert.equal(sent.at(-1).text, '答:一');
  const sid = state.data.sessions.c1;
  assert.notEqual(sid, '00000000-0000-0000-0000-00000000dead');
  await router.enqueue('c1', '[用户消息]\n二', { msgId: 'u2', owner: true });
  const pid = router.procs.get('c1').session.pid;
  await router.enqueue('c1', '[用户消息]\n三', { msgId: 'u3', owner: true });
  assert.equal(router.procs.get('c1').session.pid, pid);
  // 项目的 CLAUDE.md 变了 → 系统提示词变了 → 进程重启，会话不变
  fs.writeFileSync(path.join(root, 'proj', 'CLAUDE.md'), '# 新规矩\n提交前跑测试');
  const n = calls().length;
  await router.enqueue('c1', '[用户消息]\n四', { msgId: 'u4', owner: true });
  const c = calls().slice(n).at(-1);
  assert.notEqual(router.procs.get('c1').session.pid, pid);
  assert.equal(c.args[c.args.indexOf('--resume') + 1], sid);
  assert.match(fs.readFileSync(c.args[c.args.indexOf('--system-prompt-file') + 1], 'utf8'), /提交前跑测试/);
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }); // 旧进程退出了
  fs.rmSync(path.join(root, 'proj', 'CLAUDE.md'));
  router.reset('c1');
  assert.equal(router.procs.size, 0);
  assert.equal(state.data.sessions.c1, undefined);
  await router.drain();
});

test('常驻：空闲超过 idleMin 自动退出，下次用时再起', async () => {
  const { router, state } = setup({ cfg: persistCfg({ idleMin: 0.005 }) }); // 0.3 秒
  await router.enqueue('c1', '[用户消息]\n一', { msgId: 'u1', owner: true });
  const sid = state.data.sessions.c1;
  const pid = router.procs.get('c1').session.pid;
  await until(() => router.procs.size === 0);
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  const n = calls().length;
  await router.enqueue('c1', '[用户消息]\n二', { msgId: 'u2', owner: true });
  const c = calls().slice(n)[0];
  assert.equal(c.args[c.args.indexOf('--resume') + 1], sid);
  await router.drain();
});

test('ClaudeSession / runClaudeStream：结果、文本增量、退出后不可再用', async () => {
  const base = ['--tools', ''];
  const chunks = [];
  const r = await runClaudeStream([...base, '--session-id', 's1'], '[x]\nSAY[<reply>a</reply>|PAUSE|<reply>b</reply>]END', { timeoutSec: 5, onText: (d) => chunks.push(d) });
  assert.equal(r.text, '<reply>a</reply><reply>b</reply>');
  assert.deepEqual(chunks, ['<reply>a</reply>', '<reply>b</reply>']);
  assert.equal(r.sessionId, 's1');
  assert.equal(r.ctxTokens, 15);
  assert.ok(r.timing.firstMs >= 0 && r.timing.genMs >= 100);
  await r.closed;
  await assert.rejects(runClaudeStream(base, 'CRASH', { timeoutSec: 5 }), /退出码 3|没有结果/);
  await assert.rejects(runClaudeStream(base, 'HANG', { timeoutSec: 0.2 }), /超时/);
  const s = new ClaudeSession({ args: [...base, '--session-id', 's2'] });
  assert.equal((await s.send('[x]\n一')).text, '<reply>答:一</reply>');
  assert.equal((await s.send('[x]\n二')).fresh, false);
  await assert.rejects(s.send('CRASH'), /常驻进程退出了/);
  assert.equal(s.alive, false);
  await assert.rejects(s.send('[x]\n三'), /已经退出/);
});

test('会话过长：后台生成摘要，下一轮换新会话并带上摘要；router.rotate.maxContextTokens = 0 不换', async () => {
  const { router, state, sent } = setup({ cfg: persistCfg({}, { rotate: { maxContextTokens: 1000, summaryTimeoutSec: 5 } }) });
  await router.enqueue('c1', '[用户消息]\n一', { msgId: 'u1', owner: true });
  const sid1 = state.data.sessions.c1;
  assert.equal(state.data.handover, undefined);
  state.data.sent.c1 = [{ at: Date.now() + 60_000, who: '用户', text: '摘要之后说的话' }];
  await router.enqueue('c1', '[用户消息]\nBIGCTX 二', { msgId: 'u2', owner: true }); // 这一轮的上下文超过阈值
  await until(() => state.data.handover?.c1);
  assert.equal(state.data.sessions.c1, sid1); // 摘要备好之前还在用旧会话
  assert.deepEqual({ from: state.data.handover.c1.from, summary: state.data.handover.c1.summary }, { from: sid1, summary: '之前在聊登录功能，用户要求以后都用中文' });
  const sum = calls().find((c) => c.input.includes('交接摘要'));
  assert.ok(sum.args.includes('--fork-session') && sum.args.includes('--no-session-persistence')); // 不动正在用的会话
  assert.equal(sum.args[sum.args.indexOf('--resume') + 1], sid1);
  const n = calls().length;
  await router.enqueue('c1', '[用户消息]\n三', { msgId: 'u3', owner: true });
  const c = calls().slice(n)[0];
  assert.notEqual(state.data.sessions.c1, sid1);
  assert.equal(c.args[c.args.indexOf('--session-id') + 1], state.data.sessions.c1);
  assert.match(c.input, /^\[系统：这个群之前的对话太长，已经换成新的会话[^\n]*\]\n之前在聊登录功能，用户要求以后都用中文\n\n\[写摘要之后主聊天流里又有这些消息\]\n用户：摘要之后说的话\n\n\[摘要到此为止，下面是这一轮的输入\]\n\[用户消息\]\n三/);
  assert.equal(state.data.handover.c1, undefined); // 只带一次
  assert.equal(sent.at(-1).text.startsWith('答:'), true);
  await router.enqueue('c1', '[用户消息]\n四', { msgId: 'u4', owner: true });
  assert.doesNotMatch(calls().at(-1).input, /已经换成新的会话/);
  await router.drain();

  const off = setup({ cfg: persistCfg({}, { rotate: { maxContextTokens: 0 } }) });
  await off.router.enqueue('c1', '[用户消息]\nBIGCTX', { msgId: 'u1', owner: true });
  await sleep(100);
  assert.equal(off.state.data.handover, undefined);
  await off.router.drain();
});

// ---------- 4 / 8. 不带工具、模型与力度 ----------
test('缺省不给 router 任何工具；提示词按开关换说法；模型和思考力度是配置项', async () => {
  assert.deepEqual(DEFAULT_CONFIG.router.tools, []);
  assert.deepEqual(toolArgs(DEFAULT_CONFIG, ['/a']), ['--tools', '']);
  assert.deepEqual(features(DEFAULT_CONFIG), { tools: false, merge: true, autoApprove: true, progressDirect: true, digestDirect: true });
  const sysOf = async (cfg, { consult = false } = {}) => {
    const { router, state } = setup({ cfg });
    if (consult) state.data.consults = { c1: { approved: true } };
    const n = calls().length;
    await router.enqueue('c1', '[用户消息]\n在吗', { msgId: 'u1', owner: true });
    await router.drain();
    const c = calls().slice(n)[0];
    return { sys: fs.readFileSync(c.args[c.args.indexOf('--system-prompt-file') + 1], 'utf8'), args: c.args, input: c.input };
  };
  const now = await sysOf(makeCfg());
  assert.match(now.sys, /你没有任何工具/);
  assert.match(now.sys, /一律用 <lookup>/);
  assert.match(now.sys, /<merge task="fix-login-crash" push="true"\/>/);
  assert.match(now.sys, /先输出 <reply>，再输出其他标签/);
  assert.match(now.sys, /你不要自己决定放行/);
  assert.doesNotMatch(now.sys, /自己有工具|几秒内能完成的事|一两分钟|你可以用 Read 直接看图|\[进度检查|\[概况检查|notify="/);
  assert.match(now.input, /【分工】你没有任何工具/);
  assert.doesNotMatch(now.input, /【你现在的能力】/);
  assert.ok(!now.args.includes('--model') && !now.args.includes('--effort') && !now.args.includes('--add-dir'));
  // 咨询群同样不带工具
  const consult = await sysOf(makeCfg(), { consult: true });
  assert.equal(consult.args[consult.args.indexOf('--tools') + 1], '');
  assert.match(consult.sys, /你自己没有工具：不用查就能答的直接答/);
  // 配置改回来：旧的工具、旧的说法都回来
  const legacy = await sysOf(makeCfg({ router: { tools: ['Read', 'Bash'], model: 'sonnet', effort: 'low', merge: { enabled: false } }, worker: { approval: { auto: false }, progressDirect: false } }));
  assert.match(legacy.sys, /自己有工具/);
  assert.match(legacy.sys, /用户要合并时派一个 write 任务去做/);
  assert.match(legacy.sys, /\[进度检查 …\]/);
  assert.match(legacy.sys, /一般操作 → 直接 <allow req="…"\/>/);
  assert.doesNotMatch(legacy.sys, /<merge /);
  assert.match(legacy.input, /【你现在的能力】你自己有这些工具：Read、Bash/);
  assert.equal(legacy.args[legacy.args.indexOf('--tools') + 1], 'Read,Bash');
  assert.equal(legacy.args[legacy.args.indexOf('--model') + 1], 'sonnet');
  assert.equal(legacy.args[legacy.args.indexOf('--effort') + 1], 'low');
});

// ---------- 3. <merge> ----------
const mergeTasks = () => ({
  t1: { id: 't1', title: '修登录', anchor: 'a1', chatId: 'c1', owner: 'owner', status: 'done', worktree: { repo: '/repo', path: '/wt/t1', branch: 'botproxy/t1' } },
  t2: { id: 't2', title: '只读', anchor: 'a2', chatId: 'c1', owner: 'owner', status: 'done' },
  t3: { id: 't3', title: '在跑', anchor: 'a3', chatId: 'c1', owner: 'owner', status: 'running', worktree: { repo: '/repo', path: '/wt/t3', branch: 'botproxy/t3' } },
});
function fakeMerge(router, result = { status: 'merged', ff: true, target: 'main', pushed: true, text: '已把分支 botproxy/t1 合并进 main（快进）。已推送到 origin/main（abc..def，2 个提交）。' }) {
  const seen = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  router.mergeBranch = async (opts) => { seen.push(opts); await gate; return result; };
  return { seen, release };
}

test('解析 <merge>', () => {
  const r = parseRouterOutput('<reply>开始合并</reply><merge task="fix-login" push="true"/><merge task="b"/><merge push="true"/><merge task="c" push="false"></merge>');
  assert.deepEqual(r.merges, [{ task: 'fix-login', push: true }, { task: 'b', push: false }, { task: 'c', push: false }]);
  assert.equal(r.reply, '开始合并');
  assert.equal(parseRouterOutput('<merge task="x"/>').reply, ''); // 只有它时原文不当回复发出去
});

test('<merge>：这一轮立刻结束，后台合并，结果作为事件回来并回在发起那条消息下', async () => {
  const cfg = makeCfg({ router: { merge: { enabled: true, verify: { '/repo': 'npm test' }, verifyTimeoutSec: 7, pushTimeoutSec: 8 } } });
  const { router, sent, asked, state } = setup({ raws: ['<reply>开始合并</reply><merge task="t1" push="true"/>', '<reply>在的</reply>', '<reply>合并并推送好了</reply><task slug="x" title="多余">不许派</task><merge task="t1"/>'], tasks: mergeTasks(), cfg });
  const { seen, release } = fakeMerge(router);
  await router.enqueue('c1', '[用户消息]\n合并上线吧', { msgId: 'u1', senderId: 'owner', owner: true });
  assert.deepEqual(sent, [{ text: '开始合并', replyTo: 'u1', quote: true }]);
  assert.equal(router.inflight, 0); // 这一轮已经结束
  assert.equal(router.busy, true); // 但合并还在进行：自动更新要等它
  assert.deepEqual(seen, [{ repo: '/repo', branch: 'botproxy/t1', push: true, worktree: '/wt/t1', cleanWorktree: true, mayClean: seen[0].mayClean, verify: 'npm test', verifyTimeoutSec: 7, pushTimeoutSec: 8, log: seen[0].log }]);
  assert.equal(Object.values(state.data.merges)[0].task, 't1');
  await router.enqueue('c1', '[用户消息]\n在吗', { msgId: 'u2', owner: true }); // 合并期间照常接话
  release();
  await until(() => asked.length === 3);
  await router.drain();
  assert.match(asked[2], /^\[合并结果 任务=t1「修登录」 状态=merged 要求推送=是 已推送=是\]\n已把分支 botproxy\/t1 合并进 main/);
  assert.deepEqual(sent[2], { text: '合并并推送好了', replyTo: 'u1', quote: true });
  assert.match(sent[3].text, /^接下来我想派任务：「多余」/); // 合并结果这一轮不许派任务
  assert.equal(seen.length, 1); // 也不许再合并
  assert.deepEqual(state.data.merges, {});
  assert.equal(state.data.tasks.t1.merged.pushed, true);
  assert.equal(state.data.tasks.t1.worktreeRemoved, undefined); // 合并结果里没说清理了，就不标
  assert.equal(router.busy, false);
});

test('<merge>：合并推送后 worktree 清理了就在任务状态里标成已清理；配置可关掉自动清理', async () => {
  const run = async (result, merge = { enabled: true }) => {
    const s = setup({ raws: ['<merge task="t1" push="true"/>', '<silent/>'], tasks: mergeTasks(), cfg: makeCfg({ router: { merge } }) });
    const { seen, release } = fakeMerge(s.router, result);
    release();
    await s.router.enqueue('c1', '[用户消息]\n合并', { msgId: 'u1', owner: true });
    await until(() => s.asked.length === 2);
    await s.router.drain();
    return { seen, ...s };
  };
  const ok = await run({ status: 'merged', target: 'main', pushed: true, cleanup: { done: true, reason: '' }, text: '已推送。任务的 worktree（/wt/t1）已清理，分支 botproxy/t1 保留。' });
  assert.equal(ok.seen[0].cleanWorktree, true);
  assert.equal(ok.seen[0].mayClean('/wt/t1'), true);
  assert.equal(ok.seen[0].mayClean('/wt/t3'), false); // t3 还在运行：它的目录不能删
  assert.equal(ok.state.data.tasks.t1.worktreeRemoved, true);
  assert.match(ok.asked[1], /worktree（\/wt\/t1）已清理/);
  const kept = await run({ status: 'merged', target: 'main', pushed: true, cleanup: { done: false, reason: 'git worktree remove 失败' }, text: '已推送。' });
  assert.equal(kept.state.data.tasks.t1.worktreeRemoved, undefined);
  assert.equal(kept.state.data.tasks.t1.merged.pushed, true); // 清理失败不影响合并结果
  assert.equal((await run(undefined, { enabled: true, cleanWorktree: false })).seen[0].cleanWorktree, false);
});

test('<merge> 只在 owner / 副 owner 说话的轮次或任务结束的轮次里生效，其余丢弃', async () => {
  const run = async (ctx, raw = '<merge task="t1" push="true"/>', over = {}) => {
    const s = setup({ raws: [raw, '<silent/>'], tasks: mergeTasks(), cfg: makeCfg(over) });
    if (ctx.consult) s.state.data.consults = { c1: { approved: true } };
    const { seen, release } = fakeMerge(s.router);
    release();
    await s.router.enqueue('c1', '[输入]', ctx);
    await s.router.drain();
    return { seen, ...s };
  };
  assert.equal((await run({ msgId: 'u1', owner: true })).seen.length, 1);
  assert.equal((await run({ taskId: 't1', kind: 'thread', msgId: 'u1', owner: true })).seen.length, 1); // 在任务话题里说
  assert.equal((await run({ taskId: 't1', kind: 'notice', msgId: 'u1', userMsgId: 'u1', owner: true })).seen.length, 1); // 回复任务通知
  assert.equal((await run({ taskId: 't1', kind: 'done' })).seen.length, 1); // 任务结束的轮次：只能合并刚结束的这个
  assert.equal((await run({ taskId: 't2', kind: 'done' })).seen.length, 0); // 别的任务结束的轮次里不能合并 t1
  const failed = mergeTasks(); failed.t1.status = 'failed';
  const f = setup({ raws: ['<merge task="t1"/>'], tasks: failed });
  const fm = fakeMerge(f.router); fm.release();
  await f.router.enqueue('c1', '[任务结束]', { taskId: 't1', kind: 'done' });
  assert.equal(fm.seen.length, 0); // 没成功的任务不在结束轮里自动合并
  for (const ctx of [{ msgId: 'u1', guest: true, senderId: 'g' }, { msgId: 'u1' /* 没有 owner 标记 */ }, { kind: 'lookup', msgId: 'u1', owner: true }, { kind: 'merge', msgId: 'u1', owner: true },
    { taskId: 't1', kind: 'approval' }, { taskId: 't1', kind: 'progress' }, { taskId: 't1', kind: 'alert' }, { kind: 'digest' }, { msgId: 'u1', owner: true, consult: true }]) {
    const r = await run(ctx);
    assert.equal(r.seen.length, 0, JSON.stringify(ctx));
    // 丢弃时告诉 router 这次没有合并（它可能已经跟用户说了「开始合并」）；合并结果、概况的轮次除外
    if (!['merge', 'digest'].includes(ctx.kind)) assert.match(r.asked[1] || '', /^\[合并结果 任务=t1「修登录」 状态=未启动\]\n没有合并：/, JSON.stringify(ctx));
    else assert.equal(r.asked.length, 1);
  }
  assert.equal((await run({ msgId: 'u1', owner: true }, undefined, { router: { merge: { enabled: false } } })).seen.length, 0); // 开关关掉
});

test('<merge>：任务不存在、还在运行、没有分支时不合并，并以事件告诉 router；重复的请求忽略', async () => {
  const { router, asked, sent } = setup({ raws: ['<merge task="nope"/><merge task="t2"/><merge task="t3"/><merge task="t1"/><merge task="t1"/>', '<reply>甲</reply>', '<reply>乙</reply>', '<reply>丙</reply>', '<reply>丁</reply>'], tasks: mergeTasks() });
  const { seen, release } = fakeMerge(router, { status: 'conflict', pushed: false, text: '合并没有做成：有冲突，冲突的文件：a.txt。已恢复原状。' });
  release();
  await router.enqueue('c1', '[用户消息]\n都合了', { msgId: 'u1', owner: true });
  await until(() => asked.length === 5);
  await router.drain();
  assert.equal(seen.length, 1);
  const events = asked.slice(1).map((a) => a.split('\n\n【当前项目】')[0]);
  assert.ok(events.some((e) => /^\[合并结果 任务=nope 状态=未启动\]\n没有合并：找不到任务 nope/.test(e)));
  assert.ok(events.some((e) => /任务=t2「只读」 状态=未启动\]\n没有合并：任务 t2 没有自己的分支/.test(e)));
  assert.ok(events.some((e) => /任务=t3「在跑」 状态=未启动\]\n没有合并：任务 t3 还在运行/.test(e)));
  assert.ok(events.some((e) => /任务=t1「修登录」 状态=conflict\]\n合并没有做成：有冲突/.test(e)));
  assert.equal(sent.length, 4);
  assert.ok(sent.every((m) => m.replyTo === 'u1' || m.replyTo === null));
});

test('<merge>：任务结束轮次发起的，结果像任务通知一样发在主聊天流并 @ 人；重启时没开始的接着做，做到一半的如实告知', async () => {
  const { router, sent, asked } = setup({ raws: ['<reply>做完了，按规则直接合并上线</reply><merge task="t1" push="true"/>', '<reply>已合并并推送</reply>'], tasks: mergeTasks() });
  const { release } = fakeMerge(router);
  release();
  await router.enqueue('c1', '[任务结束 id=t1]', { taskId: 't1', kind: 'done' });
  await until(() => asked.length === 2);
  await router.drain();
  assert.deepEqual(sent.map((m) => [m.text, m.mention, m.replyTo]), [
    ['【t1 修登录】\n做完了，按规则直接合并上线', 'owner', undefined], ['做完了，按规则直接合并上线', undefined, 'a1'],
    ['【t1 修登录】\n已合并并推送', 'owner', undefined], ['已合并并推送', undefined, 'a1']]);

  const b = setup({ raws: ['<reply>合并被打断了，我先看看状态</reply>', '<reply>补做的合并好了</reply>'], tasks: mergeTasks() });
  const fm = fakeMerge(b.router); fm.release();
  const origin = { msgId: 'u1', senderId: 'owner', from: '' };
  b.state.data.merges = {
    M1: { id: 'M1', chatId: 'c1', task: 't1', title: '修登录', push: true, origin, repo: '/repo', branch: 'botproxy/t1', started: 123 },
    M2: { id: 'M2', chatId: 'c1', task: 't3', title: '在跑', push: false, origin, repo: '/repo', branch: 'botproxy/t3' },
  };
  await b.router.recover();
  await until(() => b.asked.length === 2);
  await b.router.drain();
  assert.deepEqual(fm.seen.map((s) => s.branch), ['botproxy/t3']); // 只重做没开始的
  assert.ok(b.asked.some((a) => /^\[合并结果 任务=t1「修登录」 状态=中断 [^\n]*\]\n合并任务 t1 的分支时 bot 重启了/.test(a)));
  assert.deepEqual(b.state.data.merges, {});
});

test('<merge>：真实的 git 仓库里走一遍（快进合并 + 推送到上游）', async () => {
  const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const remote = path.join(tmp, 'remote.git');
  const repo = path.join(tmp, 'repo');
  const wt = path.join(tmp, 'wt-t1');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
  git(repo, 'remote', 'add', 'origin', remote); git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'worktree', 'add', '-q', '-b', 'botproxy/t1', wt);
  fs.writeFileSync(path.join(wt, 'b.txt'), '2\n');
  git(wt, 'add', '.'); git(wt, 'commit', '-qm', 'task work');
  const tasks = { t1: { id: 't1', title: '加文件', anchor: 'a1', chatId: 'c1', owner: 'owner', status: 'done', worktree: { repo, path: wt, branch: 'botproxy/t1' } } };
  const wtTip = git(wt, 'rev-parse', 'HEAD');
  const { router, asked, sent, state } = setup({ raws: ['<reply>开始合并</reply><merge task="t1" push="true"/>', '<reply>好了</reply>'], tasks });
  await router.enqueue('c1', '[用户消息]\n合并上线', { msgId: 'u1', owner: true });
  await until(() => asked.length === 2, 15000);
  await router.drain();
  assert.match(asked[1], /^\[合并结果 任务=t1「加文件」 状态=merged 要求推送=是 已推送=是\]/);
  assert.match(asked[1], /快进[\s\S]*已推送到 origin\/main[\s\S]*worktree（.*wt-t1）已清理，分支 botproxy\/t1 保留/);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), wtTip);
  assert.equal(fs.existsSync(wt), false); // 推送成功后自动清理
  assert.equal(git(repo, 'rev-parse', 'botproxy/t1'), wtTip); // 分支保留
  assert.equal(state.data.tasks.t1.worktreeRemoved, true);
  assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'main'], { encoding: 'utf8' }).trim(), git(repo, 'rev-parse', 'HEAD'));
  assert.deepEqual(sent.at(-1), { text: '好了', replyTo: 'u1', quote: true });
});

// ---------- 1. 确认处理层的接线 ----------
function gatedWorkers(review, approval = {}) {
  const state = { data: { tasks: {}, bindings: {}, seq: 0 }, save() {} };
  const asked = [];
  const notes = [];
  const w = new Workers({ worker: { workspaceRoot: root, defaultCwd: root, approvalTimeoutMin: 1, approval: { auto: true, ...approval } } }, state, () => {}, (t, a) => asked.push(a), () => {}, () => {});
  const seen = [];
  w.gate = { review: async (task, tool, input, extra) => { seen.push({ tool, input, extra }); return review(tool, input); } };
  w.onAutoNotify = (t, note) => notes.push(note);
  const task = { id: 't1', chatId: 'c1', title: '任务', status: 'running', cwd: root };
  state.data.tasks.t1 = task;
  return { w, task, asked, notes, seen };
}

test('确认请求先过确认处理层：规则放行、小模型放行（含告知）不进 router，记进 approved 并标明来源；上报的才交给 router', async () => {
  const { w, task, asked, notes, seen } = gatedWorkers((tool, input) => {
    if (input.command === 'npm test') return { verdict: 'allow', by: 'rule', reason: '构建测试' };
    if (input.command === 'node -e 1') return { verdict: 'allow', by: 'model', reason: '' };
    if (input.command === 'npm install left-pad') return { verdict: 'notify', by: 'model', note: '安装了依赖 left-pad' };
    return { verdict: 'escalate', by: 'hard', reason: 'git push 是对外操作' };
  });
  assert.deepEqual(await w.requestApproval(task, 'Bash', { command: 'npm test' }), { allow: true });
  assert.deepEqual(await w.requestApproval(task, 'Bash', { command: 'node -e 1' }), { allow: true });
  assert.deepEqual(await w.requestApproval(task, 'Bash', { command: 'npm install left-pad' }), { allow: true });
  assert.deepEqual([asked.length, w.approvals.size], [0, 0]); // 都没进 router
  assert.deepEqual(notes, ['安装了依赖 left-pad']);
  assert.deepEqual(task.approved, ['〔规则放行〕Bash: npm test', '〔小模型放行〕Bash: node -e 1', '〔小模型放行〕Bash: npm install left-pad']);
  assert.equal(seen[0].extra.home, HOME);
  assert.match(seen[0].extra.previewBin, /bin\/botproxy\.mjs$/);
  // 上报：进 router，带上原因；router 答复前一直等着
  const pending = w.requestApproval(task, 'Bash', { command: 'git push origin main' });
  await until(() => asked.length === 1);
  assert.deepEqual(asked[0], { req: 'r1', tool: 'Bash', input: { command: 'git push origin main' }, why: 'git push 是对外操作' });
  assert.equal(w.pendingApprovals('c1')[0].why, 'git push 是对外操作');
  w.decide('r1', false, '用户没同意');
  assert.deepEqual(await pending, { allow: false, message: '用户没同意' });
  assert.equal(task.approved.length, 3);
});

test('确认处理层出错按上报处理；worker.approval.auto = false 时全部交给 router（旧做法）', async () => {
  const a = gatedWorkers(() => { throw new Error('boom'); });
  const p = a.w.requestApproval(a.task, 'Bash', { command: 'npm test' });
  await until(() => a.asked.length === 1);
  assert.match(a.asked[0].why, /确认处理层出错：boom/);
  a.w.decide('r1', true);
  assert.deepEqual(await p, { allow: true, message: undefined });

  const b = gatedWorkers(() => ({ verdict: 'allow', by: 'rule' }), { auto: false });
  const q = b.w.requestApproval(b.task, 'Bash', { command: 'npm test' });
  await until(() => b.asked.length === 1);
  assert.equal(b.seen.length, 0); // 没有经过确认处理层
  b.w.decide('r1', true);
  await q;
});

test('到 router 的确认请求：输入带上报原因；<allow> 只在 owner / 副 owner 说话的轮次里有效，<deny> 随时有效', async () => {
  const tasks = { t1: { id: 't1', title: '任务', anchor: 'a1', chatId: 'c1', owner: 'owner', status: 'running' } };
  const a = setup({ raws: ['<allow req="r1"/><reply>它想把代码推送到 origin/main，同意吗？</reply>'], tasks });
  await a.router.approvalRequested(tasks.t1, { req: 'r1', tool: 'Bash', input: { command: 'git push origin main' }, why: 'git push 是对外操作' });
  assert.match(a.asked[0], /^\[任务请求确认 req=r1 任务=t1「任务」\]\nBash: git push origin main\n（系统上报的原因：git push 是对外操作）/);
  assert.deepEqual(a.decided, []); // 确认事件这一轮里的 <allow> 被丢弃：任何模型都不能越过用户
  assert.deepEqual(a.sent[0], { text: '【t1 任务】\n它想把代码推送到 origin/main，同意吗？', mention: 'owner' });
  for (const ctx of [{ taskId: 't1', kind: 'done' }, { kind: 'lookup', msgId: 'u1', owner: true }, { msgId: 'u1', guest: true }, { msgId: 'u1' }]) {
    const s = setup({ raws: ['<allow req="r1"/>'], tasks });
    await s.router.enqueue('c1', '[输入]', ctx);
    assert.deepEqual(s.decided, [], JSON.stringify(ctx));
  }
  const d = setup({ raws: ['<deny req="r1">不行</deny>'], tasks });
  await d.router.enqueue('c1', '[任务结束]', { taskId: 't1', kind: 'done' });
  assert.deepEqual(d.decided, [{ req: 'r1', allow: false }]);
  // 用户回复「同意」的那一轮：放行，并记为「你同意的」
  const ok = setup({ raws: ['<allow req="r1"/>'], tasks: structuredClone(tasks) });
  await ok.router.enqueue('c1', '[用户回复了任务 t1 的通知]\n同意', { taskId: 't1', kind: 'notice', msgId: 'u1', userMsgId: 'u1', owner: true });
  assert.deepEqual(ok.decided, [{ req: 'r1', allow: true }]);
  assert.deepEqual(ok.state.data.tasks.t1.approved, ['〔你同意的〕Bash: git push']);
  // 关掉确认处理层：旧行为，router 在确认事件里可以直接放行
  const legacy = setup({ raws: ['<allow req="r1"/>'], tasks: structuredClone(tasks), cfg: makeCfg({ worker: { approval: { auto: false } } }) });
  await legacy.router.enqueue('c1', '[任务请求确认 req=r1]', { taskId: 't1', kind: 'approval', approvalReq: 'r1' });
  assert.deepEqual(legacy.decided, [{ req: 'r1', allow: true }]);
  assert.deepEqual(legacy.state.data.tasks.t1.approved, ['Bash: git push']);
});

test('「放行并告知」由系统直接在任务话题里说一句；任务结束时只提小模型放行和用户同意的', async () => {
  const tasks = { t1: { id: 't1', title: '任务', anchor: 'a1', chatId: 'c1', owner: 'owner', status: 'done', startedAt: 1, endedAt: 2000,
    approved: ['〔规则放行〕Bash: npm test', '〔规则放行〕Bash: ls', '〔小模型放行〕Bash: npm i', '〔你同意的〕Bash: git push'] } };
  const { router, sent, asked } = setup({ raws: ['<reply>做完了</reply>'], tasks });
  await router.approvalNotified(tasks.t1, '安装了依赖 left-pad');
  assert.deepEqual(sent, [{ text: 'ℹ️ 安装了依赖 left-pad', replyTo: 'a1' }]);
  assert.equal(asked.length, 0); // 不进队列
  await router.taskDone(tasks.t1, '结果');
  assert.match(asked[0], /按规则自动放行了 2 项常规操作，小模型判断后放行了 1 项，用户同意了 1 项[^\n]*\/approvals t1/);
  const quiet = setup({ raws: ['<reply>做完了</reply>'], tasks: { t1: { ...tasks.t1, approved: ['〔规则放行〕Bash: npm test'] } } });
  await quiet.router.taskDone(quiet.state.data.tasks.t1, '结果');
  assert.doesNotMatch(quiet.asked[0], /放行/); // 只有规则放行的：不用跟用户提
});

// ---------- 2. 进度检查不占 router 的轮次 ----------
test('进度检查由小模型在队列外判断：值得说直接发到任务话题（不 @）；不值得说什么都不做；跑偏或卡住才入队让 router 问用户', async () => {
  const tasks = { t1: { id: 't1', title: '修登录', ask: '修掉登录页的崩溃', anchor: 'a1', chatId: 'c1', owner: 'owner', status: 'running', startedAt: Date.now() - 5 * 60_000 } };
  const { router, sent, asked, state } = setup({ raws: ['<reply>任务好像卡住了，要取消吗？</reply><task slug="x" title="别派">x</task>'], tasks });
  const inputs = [];
  const outs = ['<say>已经查明原因，正在改登录页的校验逻辑。</say>', '<silent/>', '胡言乱语', '<alert>同一个测试连续失败了 6 次，在原地打转</alert>', '<alert>还是卡着</alert>'];
  router.runSmall = async (sys, input, opts) => { inputs.push({ sys, input, opts }); return outs.shift(); };
  const info = { entries: ['做：Read a.mjs', '说：找到原因了'], idleMin: 0, stepCount: 12 };
  await router.progress(tasks.t1, info);
  assert.deepEqual(sent, [{ text: '已经查明原因，正在改登录页的校验逻辑。', replyTo: 'a1' }]);
  assert.equal(asked.length, 0); // 没占 router 的轮次
  assert.equal(router.inflight, 0);
  assert.match(inputs[0].sys, /值得说：有阶段性进展/);
  assert.match(inputs[0].input, /【用户交代的事】\n修掉登录页的崩溃[\s\S]*做：Read a\.mjs\n说：找到原因了/);
  assert.equal(inputs[0].opts.model, 'haiku');
  await router.progress(tasks.t1, info);
  await router.progress(tasks.t1, info);
  assert.equal(sent.length, 1); // <silent/> 和认不出的输出都不说
  assert.match(inputs[1].input, /【之前已经汇报过的】\n- 已经查明原因/); // 上次说过什么带给它，避免重复
  await router.progress(tasks.t1, info);
  await router.drain();
  assert.match(asked[0], /^\[任务可能有问题 任务=t1「修登录」 已运行 5 分钟，共 12 步\]\n观察员的看法：同一个测试连续失败了 6 次/);
  assert.deepEqual(sent.slice(1).map((m) => [m.text.split('\n')[0], m.mention]), [['【t1 修登录】', 'owner'], ['任务好像卡住了，要取消吗？', undefined], ['【t1 修登录】', 'owner']]);
  assert.match(sent.at(-1).text, /接下来我想接着做：「别派」/); // 这一轮不许派任务
  assert.ok(state.data.tasks.t1.alertedAt);
});

test('进度检查：十分钟内不重复提醒；任务已结束或小模型出错时不说；worker.progressDirect = false 退回交给 router', async () => {
  const mk = () => ({ t1: { id: 't1', title: '修登录', anchor: 'a1', chatId: 'c1', owner: 'owner', status: 'running', startedAt: Date.now() - 60_000, alertedAt: Date.now() - 60_000 } });
  const info = { entries: ['做：x'], idleMin: 0, stepCount: 1 };
  const a = setup({ raws: [], tasks: mk() });
  a.router.runSmall = async () => '<alert>卡住了</alert>';
  await a.router.progress(a.state.data.tasks.t1, info);
  assert.equal(a.asked.length, 0);
  a.router.runSmall = async () => { a.state.data.tasks.t1.status = 'done'; return '<say>快好了</say>'; };
  await a.router.progress(a.state.data.tasks.t1, info);
  a.state.data.tasks.t1.status = 'running';
  a.router.runSmall = async () => { throw new Error('超时'); };
  await a.router.progress(a.state.data.tasks.t1, info);
  assert.deepEqual(a.sent, []);

  const b = setup({ raws: ['<silent/>'], tasks: mk(), cfg: makeCfg({ worker: { progressDirect: false } }) });
  b.router.runSmall = async () => { throw new Error('不该调用小模型'); };
  await b.router.progress(b.state.data.tasks.t1, info);
  assert.match(b.asked[0], /^\[进度检查 任务=t1「修登录」/);
});

test('parseProgress / progressInput', () => {
  assert.deepEqual(parseProgress('<say> 改完了一半 </say>'), { verdict: 'say', text: '改完了一半' });
  assert.deepEqual(parseProgress('<silent/>'), { verdict: 'silent', text: '' });
  assert.deepEqual(parseProgress(''), { verdict: 'silent', text: '' });
  assert.equal(parseProgress('<alert>跑偏了</alert><say>x</say>').verdict, 'alert');
  assert.match(progressInput({ id: 't', title: '标题', startedAt: 0 }, { entries: [], idleMin: 12, stepCount: 3 }, 600_000), /已运行 10 分钟，共执行 3 步[\s\S]*标题[\s\S]*已经 12 分钟没有动静/);
});

// ---------- lookup 小兵能读用户发来的图片 ----------
test('查询小兵的目录权限覆盖用户发来的图片和文件（files 目录）', async () => {
  const state = { data: { tasks: {}, bindings: {}, seq: 0 }, save() {} };
  let wake;
  const finished = new Promise((r) => { wake = r; });
  const w = new Workers({ worker: { workspaceRoot: root, defaultCwd: root, approvalTimeoutMin: 1, resultMaxChars: 6000, maxConcurrent: 6 } }, state, () => {}, () => {}, () => {}, () => wake());
  const n = calls().length;
  w.startLookup({ id: 'Q1', chatId: 'c1', prompt: `[x]\n看一下 ${HOME}/files/a.png 这张图里是什么`, cwd: root });
  await finished;
  const { args } = calls().slice(n)[0];
  assert.equal(args[args.indexOf('--add-dir') + 1], path.join(HOME, 'files'));
  assert.ok(args[args.indexOf('--allowedTools') + 1].split(',').includes('Read'));
  assert.match(args[args.indexOf('--settings') + 1], /PreToolUse[\s\S]*lookup-guard\.mjs/); // 预先放行的读取也过密钥检查
  assert.deepEqual(w.lookupApproval({ id: 'Q1' }, 'Read', { file_path: `${HOME}/files/a.png` }), { allow: true });
});

test('和「任务关闭」合在一起：<close> 只在 owner 亲口说话的轮次生效，合并结果 / 查询结果 / 转交过来的需求触发的轮次里丢弃', async () => {
  const tasks = { t1: { id: 't1', chatId: 'c1', title: '修登录', status: 'done', mode: 'write', engine: 'claude', startedAt: 1, endedAt: 2, anchor: 'a1' } };
  const { router, workers, sent } = setup({ raws: ['<close task="t1"/>', '<close task="t1"/>', '<close task="t1"/>', '<reply>好</reply><close task="t1"/>'], tasks });
  const closed = [];
  workers.closeTask = (id, chatId, opts) => { closed.push({ id, ...opts }); return { task: tasks[id], message: `${id} 已关闭。` }; };
  await router.enqueue('c1', '[合并结果 任务=t1 状态=merged]', { kind: 'merge', owner: true, msgId: 'u1' });
  await router.enqueue('c1', '[查询结果 Q1]', { kind: 'lookup', owner: true, msgId: 'u1' });
  await router.enqueue('c1', '[用户消息]\n私聊里转交过来的需求', { owner: true, relay: true });
  assert.deepEqual(closed, []);
  await router.enqueue('c1', '[用户消息]\n关闭吧', { owner: true, msgId: 'u2' });
  assert.deepEqual(closed, [{ id: 't1', force: false, by: 'user', needAsked: true }]);
  assert.ok(sent.some((m) => m.text.includes('t1 已关闭。')));
});
