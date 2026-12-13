// 表情：点在 bot 发的任何一条消息上都能对回去；只算对那条消息的答复。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.BOTPROXY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-reaction-'));
const { excerpt, recordSent, tagSent, reactionTarget, reactionText, reactionCovers } = await import('../src/sent.mjs');
const { Router } = await import('../src/router.mjs');
const { feishuTransport } = await import('../src/transports.mjs');

test('excerpt：短的原样；长的留开头和结尾，中间用省略号', () => {
  assert.equal(excerpt('  要推送吗？ '), '要推送吗？');
  const long = `开头${'中'.repeat(500)}结尾要推送到 origin/main 吗？`;
  const e = excerpt(long, 60);
  assert.equal(e.length, 60);
  assert.ok(e.startsWith('开头'));
  assert.ok(e.endsWith('要推送到 origin/main 吗？'));
  assert.ok(e.includes('…'));
});

test('recordSent：拆成几条的每一条都记下，后几条指回第一条；话题里的记下锚点；只留最近 500 条', () => {
  const data = {};
  recordSent(data, 'c1', [{ id: 'm1', text: '第一段' }, { id: 'm2', text: '第二段' }, { text: '没发出去' }, { id: 'm3', text: '第三段' }], { thread: 'a1' });
  assert.deepEqual(Object.keys(data.botMsgs), ['m1', 'm2', 'm3']);
  assert.equal(data.botMsgs.m1.head, undefined);
  assert.equal(data.botMsgs.m3.head, 'm1');
  assert.equal(data.botMsgs.m3.thread, 'a1');
  assert.equal(data.botMsgs.m2.text, '第二段');
  recordSent(data, 'c1', [{ text: '全都没发出去' }]);
  assert.equal(Object.keys(data.botMsgs).length, 3);
  for (let i = 0; i < 600; i++) recordSent(data, 'c1', [{ id: `x${i}`, text: 'x' }]);
  const ids = Object.keys(data.botMsgs);
  assert.equal(ids.length, 500);
  assert.equal(ids[0], 'x100');
});

test('reactionTarget：通知、任务起始消息、话题里的回复、拆分的后几条、普通回复都能对上；对不上返回 null', () => {
  const data = {
    tasks: { t1: { id: 't1', chatId: 'c1', anchor: 'a1' } },
    notices: { n1: 't1', old: 'gone' },
    anchors: { a1: 't1' },
    consultAsk: { q1: 'g9' },
  };
  recordSent(data, 'c1', [{ id: 'n1', text: '【t1】要推送吗？' }, { id: 'n2', text: '续：推送到 origin/main' }]);
  recordSent(data, 'c1', [{ id: 'a1', text: '▶ t1 开始' }, { id: 'a2', text: '（起始消息的第二段）' }]);
  recordSent(data, 'c1', [{ id: 'th1', text: '话题里的进度' }], { thread: 'a1' });
  recordSent(data, 'c1', [{ id: 'r1', text: '普通回复' }]);
  recordSent(data, 'c1', [{ id: 'r2', text: '回在别的话题里' }], { thread: 'u7' });
  recordSent(data, 'c1', [{ id: 'old', text: '任务已经不在了' }]);
  tagSent(data, 'n1', 'r5');

  const n2 = reactionTarget(data, 'n2');
  assert.deepEqual({ via: n2.via, notice: n2.notice, taskId: n2.taskId, text: n2.text, reqs: n2.reqs },
    { via: 'notice', notice: 'n1', taskId: 't1', text: '续：推送到 origin/main', reqs: ['r5'] });
  assert.equal(reactionTarget(data, 'n1').via, 'notice');
  assert.deepEqual([reactionTarget(data, 'a2').via, reactionTarget(data, 'a2').anchor], ['anchor', 'a1']);
  assert.deepEqual([reactionTarget(data, 'th1').via, reactionTarget(data, 'th1').anchor, reactionTarget(data, 'th1').taskId], ['thread', 'a1', 't1']);
  assert.deepEqual([reactionTarget(data, 'r1').via, reactionTarget(data, 'r1').chatId, reactionTarget(data, 'r1').thread], ['chat', 'c1', undefined]);
  assert.deepEqual([reactionTarget(data, 'r2').via, reactionTarget(data, 'r2').thread], ['chat', 'u7']);
  assert.equal(reactionTarget(data, 'old').via, 'chat'); // 任务记录没了：当普通消息
  assert.deepEqual([reactionTarget(data, 'q1').via, reactionTarget(data, 'q1').chatId], ['ask', 'g9']);
  assert.equal(reactionTarget(data, 'nope'), null);
  assert.equal(reactionTarget(data, undefined), null);
  // 改动之前发的通知没有原文记录，照样能对上任务
  assert.deepEqual([reactionTarget({ tasks: data.tasks, notices: { n0: 't1' } }, 'n0').via, reactionTarget({ tasks: data.tasks, notices: { n0: 't1' } }, 'n0').text], ['notice', '']);
});

test('reactionText：带上表情含义、被点消息的原文和作用范围', () => {
  const s = reactionText('OK', { text: '要推送到 origin/main 吗？', reqs: ['r5'] });
  assert.match(s, /^（点了表情 OK，表示同意 \/ 可以）\n\[点在你发的这条消息上\]\n要推送到 origin\/main 吗？\n/);
  assert.match(s, /只答复这条消息问的确认请求 r5；【待确认】里的其他请求不算答复/);
  assert.match(reactionText('ThumbsDown', { text: 'x', reqs: [] }), /^（点了表情 ThumbsDown，表示不同意 \/ 不要）[\s\S]*只答复这条消息里说的事。这条不是确认请求的通知：它不能放行或拒绝/);
  assert.equal(reactionText('HEART', { text: '' }).split('\n')[0], '（点了表情 HEART）');
  assert.ok(!reactionText('HEART', { text: '' }).includes('点在你发的这条消息上'));
});

test('reactionCovers：只认被点的消息标了的请求，且属于同一话题；没标的一个都不认', () => {
  const tasks = { t1: { anchor: 'a1' }, t2: { anchor: 'a1' }, t3: { anchor: 'a3' } };
  assert.equal(reactionCovers({ reqs: ['r5'], taskId: 't1' }, 'r5', 't1', tasks), true);
  assert.equal(reactionCovers({ reqs: ['r5'], taskId: 't1' }, 'r5', 't2', tasks), true); // 同一话题里续接的任务
  assert.equal(reactionCovers({ reqs: ['r5'], taskId: 't1' }, 'r6', 't1', tasks), false);
  assert.equal(reactionCovers({ reqs: ['r5'], taskId: 't1' }, 'r5', 't3', tasks), false); // 同号的请求属于别的任务
  assert.equal(reactionCovers({ reqs: [], taskId: 't1' }, 'r6', 't1', tasks), false);
  assert.equal(reactionCovers({ reqs: [] }, 'r9', 't3', tasks), false);
});

test('tagSent：重启前的标记不算数（请求号每次启动重新数）', () => {
  const data = {};
  recordSent(data, 'c1', [{ id: 'n1', text: '要推送吗？' }]);
  tagSent(data, 'n1', 'r1');
  assert.deepEqual(reactionTarget({ ...data, notices: {} }, 'n1').reqs, ['r1']);
  data.botMsgs.n1.boot = 'earlier-run';
  assert.deepEqual(reactionTarget({ ...data, notices: {} }, 'n1').reqs, []);
  tagSent(data, 'n1', 'r2');
  assert.deepEqual(data.botMsgs.n1.reqs, ['r2']);
});

function fakeLark() {
  let n = 0;
  class Client {
    constructor() {
      this.im = { v1: { message: {
        reply: async () => ({ data: { message_id: `om${++n}`, thread_id: 'omt1' } }),
        create: async () => ({ data: { message_id: `om${++n}` } }),
      } } };
    }
  }
  return { Client, Domain: { Feishu: 0, Lark: 1 } };
}

test('飞书 send：长消息拆成几条时返回每一条的 id 和文字', async () => {
  const t = await feishuTransport({ feishu: { appId: 'a', appSecret: 's', domain: 'feishu' } }, fakeLark());
  const long = ['a', 'b', 'c'].map((c) => c.repeat(3000)).join('\n');
  const r = await t.send('c1', long, { replyTo: 'u1', quote: true });
  assert.equal(r.id, 'om1');
  assert.deepEqual(r.parts.map((p) => p.id), ['om1', 'om2', 'om3']);
  assert.equal(r.parts.map((p) => p.text).join('\n'), long);
  const short = await t.send('c1', '话题里', { replyTo: 'a1' });
  assert.deepEqual([short.id, short.threadId, short.parts], ['om4', 'omt1', [{ id: 'om4', text: '话题里' }]]);
});

// ---- router：确认请求的通知标上请求号；表情那一轮只放行被点的那条消息问的请求 ----
function setup(raws, tasks) {
  const state = { data: { sessions: {}, tasks, bindings: { c1: '/p' }, anchors: { a1: 't1' }, inbox: [], pendingStarts: [], lookups: {}, sent: {} }, save() {} };
  const decided = [];
  const approvals = new Map([['r5', { taskId: 't1' }], ['r6', { taskId: 't1' }], ['r7', { taskId: 't2' }]]);
  const workers = {
    approvals, lookupCfg: { maxChain: 3 }, recent: () => [], pendingApprovals: () => [...approvals].map(([req, a]) => ({ req, ...a, tool: 'Bash', input: { command: 'git push' } })),
    decide: (req, allow) => { decided.push({ req, allow }); return { req, taskId: approvals.get(req)?.taskId, tool: 'Bash', input: { command: 'git push' } }; },
    cancel: () => false, markAsked() {}, lookupsRunning: () => [], startLookup: (l) => l, start: (t) => t,
  };
  let seq = 0;
  const send = async (chatId, text, opts = {}) => { const id = `m${++seq}`; recordSent(state.data, chatId, [{ id, text }], { thread: opts.replyTo && !opts.quote ? opts.replyTo : undefined }); return id; };
  const cfg = { router: { tools: [], ackAfterSec: 999, timeoutSec: 5 }, worker: { workspaceRoot: '/nonexistent-root', defaultEngine: 'claude' }, feishu: { allowedOpenIds: ['owner'] } };
  const router = new Router(cfg, state, workers, send);
  const queue = [].concat(raws);
  router.ask = async () => queue.shift() ?? '<silent/>';
  return { router, state, decided };
}

test('router：确认请求的通知标上请求号；点 OK 那一轮只放行被点那条问的请求，其余的丢掉', async () => {
  const tasks = { t1: { id: 't1', title: '任务', anchor: 'a1', chatId: 'c1', owner: 'owner', status: 'running' }, t2: { id: 't2', title: '另一个', anchor: 'a2', chatId: 'c1', owner: 'owner', status: 'running' } };
  const s = setup(['<reply>它想推送到 origin/main，同意吗？</reply>', '<allow req="r5"/><allow req="r6"/><allow req="r7"/>'], tasks);
  await s.router.approvalRequested(tasks.t1, { req: 'r5', tool: 'Bash', input: { command: 'git push origin main' } });
  const [noticeId] = Object.keys(s.state.data.notices);
  assert.deepEqual(s.state.data.botMsgs[noticeId].reqs, ['r5']);
  const copy = Object.keys(s.state.data.botMsgs).find((id) => id !== noticeId); // 抄到话题里的那份也标上
  assert.match(s.state.data.botMsgs[copy].text, /同意吗/);
  assert.deepEqual(reactionTarget(s.state.data, copy).reqs, ['r5']);
  assert.equal(reactionTarget(s.state.data, copy).via, 'thread');
  const hit = reactionTarget(s.state.data, noticeId);
  await s.router.enqueue('c1', `[用户回复了任务 t1「任务」的通知]\n${reactionText('OK', hit)}`,
    { taskId: 't1', kind: 'notice', owner: true, senderId: 'owner', reaction: { emoji: 'OK', msgId: noticeId, reqs: hit.reqs, taskId: hit.taskId } });
  assert.deepEqual(s.decided, [{ req: 'r5', allow: true }]);
});

test('router：被点的消息不是确认请求的通知时，表情放行 / 拒绝不了任何请求；不是表情的轮次不受影响', async () => {
  const tasks = { t1: { id: 't1', title: '任务', anchor: 'a1', chatId: 'c1', owner: 'owner', status: 'running' }, t2: { id: 't2', title: '另一个', anchor: 'a2', chatId: 'c1', owner: 'owner', status: 'running' } };
  const a = setup(['<allow req="r6"/><deny req="r7">不要</deny>', '<allow req="r5"/>'], tasks);
  await a.router.enqueue('c1', '[用户在任务 t1「任务」的话题里说]\n（点了表情 OK）', { taskId: 't1', kind: 'thread', owner: true, senderId: 'owner', reaction: { emoji: 'OK', msgId: 'th1', reqs: [], taskId: 't1' } });
  await a.router.enqueue('c1', '[用户消息]\n（点了表情 OK）', { owner: true, senderId: 'owner', reaction: { emoji: 'OK', msgId: 'digest1', reqs: [] } });
  assert.deepEqual(a.decided, []);
  const b = setup(['<allow req="r6"/><allow req="r7"/>'], tasks);
  await b.router.enqueue('c1', '[用户消息]\n都同意', { owner: true, senderId: 'owner', msgId: 'u1' });
  assert.deepEqual(b.decided, [{ req: 'r6', allow: true }, { req: 'r7', allow: true }]);
});
