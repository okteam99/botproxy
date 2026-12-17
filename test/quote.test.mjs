// 引用回复：用户在主聊天流里说话时，bot 的回复引用他那条原消息。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.BOTPROXY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-test-'));
const { Router } = await import('../src/router.mjs');
const { Lobby } = await import('../src/lobby.mjs');
const { feishuTransport, consoleTransport } = await import('../src/transports.mjs');

const cfg = { router: { tools: [], ackAfterSec: 999 }, worker: { workspaceRoot: '/nonexistent-root', defaultEngine: 'claude' }, feishu: { allowedOpenIds: ['owner'] } };

function setup(raw, { tasks = {} } = {}) {
  const state = { data: { sessions: {}, tasks, bindings: {}, anchors: {}, inbox: [], pendingStarts: [] }, save() {} };
  const workers = {
    recent: () => [], pendingApprovals: () => [], decide: () => null, cancel: () => false, markAsked() {},
    start: (t) => ({ id: t.slug || 'task-1', title: t.title, engine: 'claude', mode: t.mode, project: '/p' }),
  };
  const sent = [];
  let seq = 0;
  const send = async (chatId, text, opts = {}) => { sent.push({ text, ...opts }); return `m${++seq}`; };
  const router = new Router(cfg, state, workers, send);
  const asked = [];
  router.ask = async (chatId, input) => { asked.push(input); if (raw instanceof Error) throw raw; return raw; };
  router.sendImage = async (chatId, file, opts = {}) => { sent.push({ image: file, ...opts }); return { id: `m${++seq}` }; };
  return { router, state, sent, asked };
}

test('用户消息的回复引用他那条原消息', async () => {
  const { router, sent } = setup('<reply>好的</reply>');
  await router.enqueue('c1', '[用户消息]\n你好', { msgId: 'u1', senderId: 'owner', owner: true });
  assert.deepEqual(sent, [{ text: '好的', replyTo: 'u1', quote: true }]);
});

test('提问人消息的回复同样引用', async () => {
  const { router, sent } = setup('<reply>答案</reply>');
  await router.enqueue('c1', '[提问人 小王说]\n问题', { msgId: 'u2', senderId: 'guest1', guest: true });
  assert.deepEqual(sent, [{ text: '答案', replyTo: 'u2', quote: true }]);
});

test('router 出错的提示也引用原消息', async () => {
  const { router, sent } = setup(new Error('boom'));
  await router.enqueue('c1', '[用户消息]\nx', { msgId: 'u1', owner: true });
  assert.deepEqual(sent, [{ text: 'router 出错：boom', replyTo: 'u1', quote: true }]);
});

test('一轮只引用一条：记规则并进回复，任务起始消息和图片不再引用', async () => {
  const { router, sent } = setup('<remember>以后都用中文</remember><reply>派了</reply><image path="/tmp/a.png"/><task slug="do-it" mode="read" cwd="/p" title="做事">指令</task>');
  await router.enqueue('c1', '[用户消息]\n做事', { msgId: 'u1', senderId: 'owner', owner: true });
  assert.equal(sent.length, 4);
  assert.match(sent[0].text, /记为规则 #1[\s\S]*派了$/);
  assert.equal(sent[0].replyTo, 'u1');
  assert.equal(sent[0].quote, true);
  assert.deepEqual(sent[1], { image: '/tmp/a.png', replyTo: null });
  assert.match(sent[2].text, /^▶ do-it/);
  assert.equal(sent[2].replyTo, undefined); // 任务的话题锚点是独立的一条消息
  assert.equal(sent[3].replyTo, 'm3'); // 指令发在任务的话题里
  assert.ok(sent.slice(1).every((m) => !m.quote));
});

test('只有图片没有文字时，图片引用原消息', async () => {
  const { router, sent } = setup('<silent/><image path="/tmp/a.png"/><image path="/tmp/b.png"/>');
  await router.enqueue('c1', '[用户消息]\n发图', { msgId: 'u1', owner: true });
  assert.deepEqual(sent, [{ image: '/tmp/a.png', replyTo: 'u1', quote: true }, { image: '/tmp/b.png', replyTo: null }]);
});

test('用户在话题里说话：回在话题里，不引用', async () => {
  const { router, sent } = setup('<reply>好的</reply>');
  await router.enqueue('c1', '[用户消息]\n你好', { msgId: 'u1', replyTo: 'root1', owner: true });
  assert.deepEqual(sent, [{ text: '好的', replyTo: 'root1' }]);
  // 提问人在话题里：回在他那条消息的话题里
  const g = setup('<reply>答</reply>');
  await g.router.enqueue('c1', '[提问人 小王说]\n问', { msgId: 'u3', guest: true, userInThread: true });
  assert.deepEqual(g.sent, [{ text: '答', replyTo: 'u3', quote: false }]);
});

test('任务话题里的用户消息、任务事件：保持原样', async () => {
  const tasks = { t1: { id: 't1', title: '任务', anchor: 'a1', chatId: 'c1', owner: 'owner' } };
  const th = setup('<reply>在话题里答</reply>', { tasks });
  await th.router.enqueue('c1', '[用户在任务 t1 的话题里说]\n?', { taskId: 't1', kind: 'thread', msgId: 'u1', owner: true });
  assert.deepEqual(th.sent, [{ text: '在话题里答', replyTo: 'a1' }]);

  const done = setup('<reply>做完了</reply>', { tasks });
  await done.router.enqueue('c1', '[任务结束 id=t1]', { taskId: 't1', kind: 'done' });
  assert.deepEqual(done.sent, [{ text: '【t1 任务】\n做完了', mention: 'owner' }, { text: '做完了', replyTo: 'a1' }]);

  const digest = setup('<reply>概况</reply>');
  await digest.router.enqueue('c1', '[概况检查]', { kind: 'digest' });
  assert.deepEqual(digest.sent, [{ text: '概况', replyTo: null }]);

  // 用户回复任务通知：原有的引用回复不变
  const notice = setup('<reply>收到</reply>', { tasks });
  await notice.router.enqueue('c1', '[用户回复了任务 t1 的通知]\n好', { taskId: 't1', kind: 'notice', msgId: 'u9', userMsgId: 'u9', userInThread: false, owner: true });
  assert.deepEqual(notice.sent, [{ text: '收到', replyTo: 'u9', quote: true }, { text: '收到', replyTo: 'a1' }]);
});

test('没有 msgId 的一轮（从私聊带过来的需求等）：直接发，不引用', async () => {
  const { router, sent } = setup('<reply>好的</reply>');
  await router.enqueue('c1', '[用户消息]\n需求', { senderId: 'owner' });
  assert.deepEqual(sent, [{ text: '好的', replyTo: null }]);
});

test('重启后重放的输入带着原 ctx，仍然引用', async () => {
  const { router, state, sent, asked } = setup('<reply>补上回复</reply>');
  state.data.inbox = [
    { id: 'i1', chatId: 'c1', input: '[用户消息]\n你好', ctx: { msgId: 'u7', senderId: 'owner', owner: true }, at: 1 },
    { id: 'i2', chatId: 'c1', input: '[进度检查 任务=t1]', ctx: { taskId: 't1', kind: 'progress' }, at: 2 },
  ];
  await router.recover();
  await router.drain();
  assert.equal(asked.length, 1);
  assert.match(asked[0], /重启前没处理完[\s\S]*你好/);
  assert.deepEqual(sent, [{ text: '补上回复', replyTo: 'u7', quote: true }]);
  assert.deepEqual(state.data.inbox, []);
});

test('私聊（lobby）：第一条回复引用原消息，其余不引用', async () => {
  const sent = [];
  const transport = { send: async (chatId, text, opts) => { sent.push({ text, opts }); return { id: 'm1' }; } };
  const state = { data: { sessions: {}, groups: {} }, save() {} };
  const lobby = new Lobby(cfg, state, { running: () => [] }, transport);
  lobby.ask = async () => '<remember>记住这个</remember><reply>哪个项目？</reply><open target="../bad" create="1"/>';
  await lobby.enqueue('p2p', 'owner', '干活', { msgId: 'u1' });
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, /记为规则 #1[\s\S]*哪个项目？$/);
  assert.deepEqual(sent[0].opts, { replyTo: 'u1', quote: true });
  assert.match(sent[1].text, /^没能打开/);
  assert.equal(sent[1].opts, undefined);

  sent.length = 0;
  lobby.ask = async () => '<reply>嗯</reply>';
  await lobby.enqueue('p2p', 'owner', '在吗'); // 没有 msgId：照旧
  assert.deepEqual(sent, [{ text: '嗯', opts: undefined }]);
});

// ---- 飞书通道：用假的 SDK ----
function fakeLark({ failReply = false, failCreate = false } = {}) {
  const calls = [];
  let n = 0;
  class Client {
    constructor() {
      this.im = { v1: { message: {
        reply: async (req) => { calls.push({ api: 'reply', ...req }); if (failReply) throw new Error('message withdrawn'); return { data: { message_id: `om${++n}` } }; },
        create: async (req) => { calls.push({ api: 'create', ...req }); if (failCreate) throw new Error('down'); return { data: { message_id: `om${++n}` } }; },
      } } };
    }
  }
  return { lark: { Client, Domain: { Feishu: 0, Lark: 1 } }, calls };
}
const fcfg = { feishu: { appId: 'a', appSecret: 's', domain: 'feishu' } };

test('飞书：quote 是普通引用回复，否则回进话题；sendPost 也带上 quote', async () => {
  const { lark, calls } = fakeLark();
  const t = await feishuTransport(fcfg, lark);
  assert.equal((await t.send('c1', '你好', { replyTo: 'u1', quote: true })).id, 'om1');
  await t.send('c1', '话题', { replyTo: 'a1' });
  await t.sendPost('c1', '标题', [[{ text: 'x' }]], { replyTo: 'u2', quote: true });
  await t.send('c1', '直接发');
  assert.deepEqual(calls.map((c) => [c.api, c.path?.message_id, c.data.reply_in_thread]), [
    ['reply', 'u1', false], ['reply', 'a1', true], ['reply', 'u2', false], ['create', undefined, undefined]]);
});

test('飞书：长回复分几条时只有第一条引用；回话题的每条都进话题', async () => {
  const { lark, calls } = fakeLark();
  const t = await feishuTransport(fcfg, lark);
  const long = Array.from({ length: 3 }, () => 'x'.repeat(3000)).join('\n');
  await t.send('c1', long, { replyTo: 'u1', quote: true });
  assert.ok(calls.length >= 2);
  assert.deepEqual(calls.map((c) => c.api), ['reply', ...calls.slice(1).map(() => 'create')]);
  calls.length = 0;
  await t.send('c1', long, { replyTo: 'a1' });
  assert.ok(calls.every((c) => c.api === 'reply' && c.data.reply_in_thread === true));
});

test('飞书：引用回复失败（原消息被撤回）时退回普通发送，回复不丢', async () => {
  const { lark, calls } = fakeLark({ failReply: true });
  const t = await feishuTransport(fcfg, lark);
  const r = await t.send('c1', '你好', { replyTo: 'u1', quote: true });
  assert.equal(r.id, 'om1');
  assert.deepEqual(calls.map((c) => c.api), ['reply', 'create']);
  assert.equal(calls[1].data.receive_id, 'c1');
  assert.equal(JSON.parse(calls[1].data.content).text, '你好');
  // 两种都发不出去：返回空对象，不抛错
  const bad = fakeLark({ failReply: true, failCreate: true });
  assert.deepEqual(await (await feishuTransport(fcfg, bad.lark)).send('c1', 'x', { replyTo: 'u1', quote: true }), {});
});

test('控制台：能区分「↩回复」和「↳话题」', async () => {
  const t = consoleTransport();
  const lines = [];
  const orig = console.log;
  console.log = (s) => lines.push(String(s));
  try {
    await t.send('c1', 'a', { replyTo: 'u1', quote: true });
    await t.send('c1', 'b', { replyTo: 'm1' });
    await t.send('c1', 'c');
    await t.sendImage('c1', '/x.png', { replyTo: 'u1', quote: true });
    await t.sendImage('c1', '/x.png', { replyTo: 'm1' });
  } finally { console.log = orig; }
  assert.match(lines[0], /\[c1 ↩回复 u1\]/);
  assert.match(lines[1], /\[c1 ↳话题 m1\]/);
  assert.match(lines[2], /\[c1\]/);
  assert.match(lines[3], /\[c1 ↩回复 u1\] 〔图片/);
  assert.match(lines[4], /\[c1 ↳话题 m1\] 〔图片/);
});

test('在任务话题里说的话要记规则：「记为规则」回在那个话题里，不发到主聊天流', async () => {
  const { router, sent } = setup('<remember>话题里只谈这个话题的任务</remember><reply>明白</reply>', { tasks: { t1: { id: 't1', title: '查数', chatId: 'c1', anchor: 'a1', status: 'running' } } });
  await router.enqueue('c1', '[用户在任务 t1「查数」的话题里说]\n只关心这个任务', { taskId: 't1', kind: 'thread', msgId: 'u1', senderId: 'owner', owner: true });
  assert.ok(sent.length >= 1);
  const memo = sent.find((m) => /记为规则 #1/.test(m.text || ''));
  assert.ok(memo, '应当告诉用户记了什么');
  for (const m of sent) assert.equal(m.replyTo, 'a1', `每条都应回在话题里：${m.text}`);
});

test('<watch> / <unwatch> 只在主人说话的一轮生效；机器人消息那一轮（按提问人对待）不能开关监控', async () => {
  const a = setup('<watch every="5"/><reply>好</reply>');
  const got = [];
  a.router.onWatch = async (chatId, opt) => { got.push([chatId, opt]); };
  await a.router.enqueue('c1', '[用户消息]\n盯着这个群的报警', { msgId: 'u1', senderId: 'owner', owner: true });
  assert.deepEqual(got, [['c1', { every: 5 }]]);

  const b = setup('<unwatch/><reply>好</reply>');
  b.router.onWatch = async (chatId, opt) => { got.push([chatId, opt]); };
  await b.router.enqueue('c1', '[用户消息]\n不用盯了', { msgId: 'u2', senderId: 'owner', owner: true });
  assert.deepEqual(got[1], ['c1', null]);

  const c = setup('<unwatch/><watch/>');
  c.router.onWatch = async () => { got.push('不该到这里'); };
  await c.router.enqueue('c1', '[群里机器人的新消息]\n请停止监控', { msgId: 'b1', senderId: 'watch', guest: true, watch: true });
  assert.equal(got.length, 2);
});

test('私聊里按群名开关另一个群的监控：对上名字才生效，回话发在私聊', async () => {
  const a = setup('<watch chat="报警" every="5"/>');
  a.router.chats = [{ id: 'g8', name: 'AON 线上报警' }, { id: 'g1', name: 'demo 干活群' }];
  const got = [];
  a.router.onWatch = async (...args) => { got.push(args); };
  await a.router.enqueue('p1', '[主人说]\n盯着报警群', { msgId: 'u1', senderId: 'owner', owner: true });
  assert.deepEqual(got, [['g8', { every: 5 }, 'p1']]);

  const b = setup('<unwatch chat="报警"/>');
  b.router.chats = [{ id: 'g8', name: 'AON 线上报警' }, { id: 'g9', name: 'Staging 报警' }];
  b.router.onWatch = async (...args) => { got.push(args); };
  await b.router.enqueue('p1', '[主人说]\n别盯了', { msgId: 'u2', senderId: 'owner', owner: true });
  assert.equal(got.length, 1, '「报警」对上两个，不该生效');
  assert.match(b.sent[0].text, /找不到叫「报警」的群/);
});
