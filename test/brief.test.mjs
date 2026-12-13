// 任务说明完整展示：新任务的指令完整发进话题（超长时按单条上限拆成几条），续接时把新指令也发进原话题；内部记录截断时带省略号和总长度。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.BOTPROXY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-brief-'));
const { Router } = await import('../src/router.mjs');
const { feishuTransport } = await import('../src/transports.mjs');
const { chunkText, clipNote } = await import('../src/parse.mjs');

const cfg = { router: { tools: [], ackAfterSec: 999 }, worker: { workspaceRoot: '/nonexistent-root', defaultEngine: 'claude' }, feishu: { allowedOpenIds: ['owner'] }, autoUpdate: { enabled: false } };

// 假的飞书 SDK：记下每次发消息的调用
function fakeLark() {
  const calls = [];
  let n = 0;
  class Client {
    constructor() {
      this.im = { v1: { message: {
        reply: async (req) => { calls.push({ api: 'reply', ...req }); return { data: { message_id: `om${++n}`, thread_id: 'omt1', thread_message_position: n } }; },
        create: async (req) => { calls.push({ api: 'create', ...req }); return { data: { message_id: `om${++n}` } }; },
      } } };
    }
  }
  return { lark: { Client, Domain: { Feishu: 0, Lark: 1 } }, calls };
}

/** Router 接上真的飞书通道（假 SDK），workers 是假的。 */
async function setup(tasks = {}) {
  const { lark, calls } = fakeLark();
  const transport = await feishuTransport({ feishu: { appId: 'a', appSecret: 's', domain: 'feishu' } }, lark);
  const state = { data: { sessions: {}, tasks, bindings: {}, anchors: {}, inbox: [], pendingStarts: [] }, save() {} };
  const workers = {
    recent: () => [], pendingApprovals: () => [], decide: () => null, cancel: () => false, markAsked() {}, queueAhead: () => 0,
    start: (t) => { const task = { id: t.resume ? `${t.resume}-2` : t.slug, title: t.title, engine: 'claude', mode: t.mode, project: '/p', status: 'running', chatId: t.chatId }; tasks[task.id] = task; return task; },
  };
  const send = async (chatId, text, opts) => (await transport.send(chatId, text, opts)).id;
  const router = new Router(cfg, state, workers, send);
  router.pinner = async () => {};
  const textOf = (c) => JSON.parse(c.data.content).text;
  const inThread = (anchor) => calls.filter((c) => c.api === 'reply' && c.path?.message_id === anchor && c.data.reply_in_thread === true).map(textOf);
  return { router, calls, inThread, tasks };
}

// 一份很长的任务说明：一百多行，总长超过单条上限的两倍
const longPrompt = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 步：${'把这一步要做的事写清楚，'.repeat(6)}结束`).join('\n');

test('新任务：话题里的指令完整发出，超过单条上限时拆成几条依次发，拼起来和原文一致', async () => {
  assert.ok(longPrompt.length > 7000);
  const { router, calls, inThread } = await setup();
  await router.startTasks('c1', [{ prompt: longPrompt, slug: 'big', title: '大任务', mode: 'read', cwd: '', resume: '' }], { senderId: 'owner' });
  const anchor = 'om1'; // 主聊天流里的开始消息就是话题
  assert.equal(calls[0].api, 'create');
  const parts = inThread(anchor);
  assert.ok(parts.length >= 3, `拆成了 ${parts.length} 条`);
  assert.ok(parts.every((p) => p.length <= 3500));
  assert.equal(parts.join('\n'), `交给子代理的指令：\n${longPrompt}`);
  assert.ok(!parts.some((p) => p.endsWith('…')));
});

test('续接：新指令完整发进原任务的话题；指令为空时不多发', async () => {
  const tasks = { big: { id: 'big', title: '大任务', anchor: 'a1', status: 'done', chatId: 'c1' } };
  const { router, inThread } = await setup(tasks);
  await router.startTasks('c1', [{ prompt: longPrompt, title: '接着做', mode: 'write', cwd: '', resume: 'big', slug: '' }], { senderId: 'owner' });
  const parts = inThread('a1');
  assert.match(parts[0], /^▶ big-2 已开始（接着 big）：接着做$/);
  assert.equal(parts.slice(1).join('\n'), `这次交给子代理的指令：\n${longPrompt}`);
  assert.equal(tasks['big-2'].anchor, 'a1');

  const again = await setup({ big: { id: 'big', title: '大任务', anchor: 'a1', status: 'done', chatId: 'c1' } });
  await again.router.startTasks('c1', [{ prompt: '  ', title: '空', mode: 'write', cwd: '', resume: 'big', slug: '' }], { senderId: 'owner' });
  assert.equal(again.inThread('a1').length, 1, '只有开始那条');
});

test('飞书通道：拆成几条发时返回第一条的 id、最后一条的话题位置和条数；只有一条时照旧', async () => {
  const { lark } = fakeLark();
  const t = await feishuTransport({ feishu: { appId: 'a', appSecret: 's', domain: 'feishu' } }, lark);
  const r = await t.send('c1', longPrompt, { replyTo: 'a1' });
  assert.equal(r.id, 'om1');
  assert.equal(r.threadId, 'omt1');
  assert.ok(r.parts >= 3);
  assert.equal(r.threadPos, r.parts, '位置是最后一条的');
  const one = await t.send('c1', '短的', { replyTo: 'a1' });
  assert.equal(one.parts, undefined);
});

test('chunkText：没有换行的长文按上限硬切，内容一字不丢', () => {
  const s = 'x'.repeat(8000);
  const parts = chunkText(s);
  assert.deepEqual(parts.map((p) => p.length), [3500, 3500, 1000]);
  assert.equal(parts.join(''), s);
});

test('clipNote：不超过上限原样返回；超过时截断处带省略号和总长度', () => {
  assert.equal(clipNote('短的'), '短的');
  assert.equal(clipNote('x'.repeat(800)), 'x'.repeat(800));
  assert.equal(clipNote('y'.repeat(1234)), `${'y'.repeat(800)}…（共 1234 字）`);
  assert.equal(clipNote('abcdef', 3), 'abc…（共 6 字）');
  assert.equal(clipNote(undefined), '');
});
