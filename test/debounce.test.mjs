// 用户消息先等一等再交给 router（router.debounceMs）：连发合并、重新计时与上限、撤回 / 编辑、退出与重启、预热常驻进程。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-debounce-')));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
const root = path.join(tmp, 'ws');
fs.mkdirSync(path.join(root, 'proj'), { recursive: true });

const { Router } = await import('../src/router.mjs');
const { DEFAULT_CONFIG, ensureHome } = await import('../src/config.mjs');
const { feishuTransport } = await import('../src/transports.mjs');
ensureHome();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** promise 在 ms 内兑现返回 true，否则 false。 */
const settlesWithin = (p, ms) => Promise.race([p.then(() => true), sleep(ms).then(() => false)]);

function makeCfg(router = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.feishu.allowedOpenIds = ['owner'];
  cfg.worker.workspaceRoot = root;
  Object.assign(cfg.router, { ackAfterSec: 999, timeoutSec: 5, persistent: { enabled: false } }, router);
  return cfg;
}

/** raws：每轮按顺序取一个输出（函数则调用它）；router.ask 是假的，不起进程。 */
function setup({ router: rc = {}, raws = [], state: st } = {}) {
  const state = st || { data: { sessions: {}, tasks: {}, bindings: { c1: path.join(root, 'proj') }, anchors: {}, inbox: [], pendingStarts: [], lookups: {}, sent: {} }, save() {} };
  const workers = {
    lookupCfg: { maxChain: 3 }, recent: () => [], pendingApprovals: () => [], decide: () => null,
    cancel: () => false, markAsked() {}, lookupsRunning: () => [], startLookup: (l) => ({ ...l, startedAt: Date.now() }),
    start: (t) => ({ id: t.slug || 'task-1', title: t.title, engine: 'claude', mode: t.mode, project: '/p' }),
  };
  const sent = [];
  let seq = 0;
  const send = async (chatId, text, opts = {}) => { sent.push({ text, ...opts }); return `m${++seq}`; };
  const router = new Router(makeCfg(rc), state, workers, send);
  const asked = [];
  const queue = [].concat(raws);
  router.ask = async (chatId, input, io) => { asked.push(input); const r = queue.shift() ?? '<reply>好</reply>'; return typeof r === 'function' ? r(input, io) : r; };
  /** owner（或 extra 里指定的人）在 c1 主聊天流里发一条消息；input 默认是 daemon 拼的样子。 */
  const say = (msgId, text, extra = {}, input = `[用户消息]\n${text}`) =>
    router.enqueue('c1', input, { msgId, senderId: 'owner', owner: true, userText: text, ...extra });
  return { router, state, sent, asked, say };
}

/** 截获日志里的 turn-timing 行。 */
async function withTimings(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => { if (a[1] === 'turn-timing') lines.push(JSON.parse(a[2])); };
  try { await fn(); } finally { console.log = orig; }
  return lines;
}

test('缺省：先等 2 秒，从第一条算起最多等 8 秒', () => {
  assert.equal(DEFAULT_CONFIG.router.debounceMs, 2000);
  assert.equal(DEFAULT_CONFIG.router.debounceMaxMs, 8000);
});

test('几秒内连发的几条合成一轮：每来一条重新计时，回复引用最后一条，先落盘；耗时记录里单列等消息的时间', async () => {
  const { router, asked, sent, state, say } = setup({ router: { debounceMs: 120 } });
  const t0 = Date.now();
  const lines = await withTimings(async () => {
    const p = [say('u1', '第一句')];
    await sleep(70);
    p.push(say('u2', '第二句'));
    await sleep(70);
    p.push(say('u3', '第三句'));
    assert.equal(asked.length, 0, '还在等');
    assert.equal(state.data.inbox.length, 3, '等的时候已经在磁盘上');
    assert.equal(router.inflight, 3);
    await Promise.all(p);
  });
  assert.ok(Date.now() - t0 >= 250, '第三条之后又等了一整段');
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^\[用户连发了 3 条消息[^\n]*\]\n（第 1 条）\[用户消息\]\n第一句\n\n（第 2 条）\[用户消息\]\n第二句\n\n（第 3 条）\[用户消息\]\n第三句/);
  assert.deepEqual(sent.map((m) => [m.text, m.replyTo]), [['好', 'u3']]);
  assert.deepEqual(state.data.inbox, []);
  assert.equal(router.inflight, 0);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].n, 3);
  assert.ok(lines[0].holdMs >= 250, `holdMs=${lines[0].holdMs}`);
  assert.ok(lines[0].waitMs < 100, `waitMs 不含等消息的时间：${lines[0].waitMs}`);
});

test('一直有新消息也不会无限等：从第一条算起到 debounceMaxMs 就处理，后面的另起一轮', async () => {
  const { asked, say } = setup({ router: { debounceMs: 80, debounceMaxMs: 200 } });
  const p = [];
  for (let i = 1; i <= 8; i++) { p.push(say(`u${i}`, `第${i}句`)); await sleep(50); }
  await Promise.all(p);
  assert.ok(asked.length >= 2, `轮数 ${asked.length}`);
  assert.doesNotMatch(asked[0], /第8句/);
  const all = asked.join('\n');
  for (let i = 1; i <= 8; i++) assert.match(all, new RegExp(`第${i}句`));
});

test('不等的：/ 指令、表情回应（没有消息 id）、任务事件；debounceMs = 0 时用户消息也不等', async () => {
  const { router, asked, say } = setup({ router: { debounceMs: 5000 } });
  assert.ok(await settlesWithin(say('u1', '/foo'), 1000), '/ 指令');
  assert.ok(await settlesWithin(router.enqueue('c1', '[用户回复了任务 t1 的通知]\n（点了表情 OK）', { kind: 'notice', taskId: 't1', senderId: 'owner', owner: true }), 1000), '表情');
  assert.ok(await settlesWithin(router.enqueue('c1', '[任务结束 id=t1]', { kind: 'done' }), 1000), '任务事件');
  assert.equal(asked.length, 3);
  const off = setup({ router: { debounceMs: 0 } });
  assert.ok(await settlesWithin(off.say('u1', '你好'), 1000));
  assert.equal(off.router.holds.size, 0);
});

test('不同人的消息各等各的，不会合到一起', async () => {
  const { asked, say } = setup({ router: { debounceMs: 60 } });
  await Promise.all([
    say('u1', '我先说'),
    say('g1', '我也问', { senderId: 'guest1', owner: false, guest: true }, '[提问人 小王说]\n我也问'),
    say('u2', '再补一句'),
  ]);
  assert.equal(asked.length, 2);
  const owner = asked.find((a) => a.startsWith('[用户连发了 2 条消息'));
  assert.ok(owner && /我先说[\s\S]*再补一句/.test(owner));
  assert.ok(asked.some((a) => a.startsWith('[提问人 小王说]\n我也问')));
});

test('同一个人的 / 指令或表情碰上他还在等的消息：一起马上放行，保持先后；别人的不影响', async () => {
  const { router, asked, say } = setup({ router: { debounceMs: 5000 } });
  const first = say('u1', '先做这个');
  const guest = say('g1', '/x', { senderId: 'guest1', owner: false, guest: true });
  assert.ok(await settlesWithin(guest, 1000), '别人的 / 指令照常不等');
  assert.equal(asked.length, 1);
  assert.equal(router.holds.size, 1, 'owner 的还在等');
  const cmd = say('u2', '/foo');
  assert.ok(await settlesWithin(Promise.all([first, cmd]), 1000));
  const t = asked[1];
  assert.ok(t.indexOf('先做这个') >= 0 && t.indexOf('先做这个') < t.indexOf('/foo'), t);
  // 表情（没有消息 id）同样带走等着的消息
  const a = say('u3', '再做那个');
  const r = router.enqueue('c1', '[用户回复了任务 t1 的通知]\n（点了表情 OK）', { kind: 'notice', taskId: 't1', senderId: 'owner', owner: true });
  assert.ok(await settlesWithin(Promise.all([a, r]), 1000));
  assert.match(asked[2], /再做那个/);
  assert.match(asked[3], /点了表情 OK/);
  assert.equal(router.inflight, 0);
});

test('撤回：等待中或排队中、还没开始处理的不处理了，并从磁盘上删掉；全撤回了这一轮整个取消', async () => {
  const { router, asked, state, say } = setup({ router: { debounceMs: 100 } });
  const p = [say('u1', '第一句'), say('u2', '说错了'), say('u3', '第三句')];
  assert.equal(router.recall('u2'), true);
  assert.equal(state.data.inbox.length, 2);
  await Promise.all(p);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^\[用户连发了 2 条消息[^\n]*\]\n（第 1 条）\[用户消息\]\n第一句\n\n（第 2 条）\[用户消息\]\n第三句/);
  // 只有一条，撤回了：这一轮不发生
  const only = say('u4', '算了');
  assert.equal(router.recall('u4'), true);
  assert.ok(await settlesWithin(only, 50));
  await sleep(150);
  assert.equal(asked.length, 1);
  assert.equal(router.holds.size, 0);
  assert.deepEqual(state.data.inbox, []);
  assert.equal(router.inflight, 0);
  assert.equal(router.recall('u1'), false, '处理过的撤不回');
  assert.equal(router.recall('nope'), false);
  assert.equal(router.recall(undefined), false);

  // 排队中（前一轮还在处理）的也能撤
  let open;
  const gate = new Promise((r) => { open = r; });
  const b = setup({ router: { debounceMs: 0 }, raws: [async () => { await gate; return '<silent/>'; }] });
  const q = [b.say('v1', '第一轮'), b.router.enqueue('c1', '[任务结束 id=t1]', { kind: 'done' })];
  const v2 = b.say('v2', '排队中');
  assert.equal(b.router.recall('v2'), true);
  assert.ok(await settlesWithin(v2, 50));
  open();
  await Promise.all(q);
  assert.equal(b.asked.length, 2);
  assert.ok(b.asked.every((a) => !a.includes('排队中')));
  assert.deepEqual(b.state.data.inbox, []);
});

test('等完了核对一遍（router.peek）：撤回了的不处理，改过的只换掉用户原话、附带的上下文不动；查不到、出错按原样', async () => {
  const { router, asked, state, say } = setup({ router: { debounceMs: 50 } });
  const peeked = [];
  router.peek = async (id) => {
    peeked.push(id);
    if (id === 'u4') throw new Error('网络错误');
    return { u1: { deleted: true }, u2: { updated: true, text: '改过的第二句' }, u3: { updated: false } }[id] ?? null;
  };
  await Promise.all([
    say('u1', '第一句'),
    say('u2', '第二句', {}, '[用户消息]\n第二句\n\n[用户引用的消息]\n第二句的引用'),
    say('u3', '第三句'),
    say('u4', '第四句'),
    say('u5', '第五句'),
  ]);
  assert.deepEqual(peeked.sort(), ['u1', 'u2', 'u3', 'u4', 'u5']);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^\[用户连发了 4 条消息/);
  assert.doesNotMatch(asked[0], /第一句/);
  assert.match(asked[0], /（第 1 条）\[用户消息\]\n改过的第二句\n\n\[用户引用的消息\]\n第二句的引用\n\n（第 2 条）\[用户消息\]\n第三句/);
  assert.match(asked[0], /第四句[\s\S]*第五句/);
  assert.deepEqual(state.data.inbox, []);
  assert.equal(router.inflight, 0);
});

test('核对卡住最多等 1 秒，到点按原样处理', async () => {
  const { router, asked, say } = setup({ router: { debounceMs: 20 } });
  router.peek = () => new Promise(() => {});
  const t0 = Date.now();
  await say('u1', '你好');
  const took = Date.now() - t0;
  assert.ok(took >= 1000 && took < 2500, `用时 ${took}ms`);
  assert.match(asked[0], /^\[用户消息\]\n你好/);
});

test('核对途中用户撤回：那条不处理', async () => {
  const { router, asked, say } = setup({ router: { debounceMs: 20 } });
  let answer;
  router.peek = () => new Promise((r) => { answer = r; });
  const p = [say('u1', '留着'), say('u2', '撤掉')];
  while (!answer) await sleep(5);
  assert.equal(router.recall('u2'), true, '核对中的也能撤');
  answer({ updated: false });
  await Promise.all(p);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^\[用户消息\]\n留着/);
});

test('退出时还在等（或正在核对）的消息留在磁盘上；重启后重放、不再等', async () => {
  const a = setup({ router: { debounceMs: 5000 } });
  const p1 = a.say('u1', '等着的');
  await a.router.drain();
  assert.ok(await settlesWithin(p1, 50));
  assert.equal(a.asked.length, 0);
  assert.equal(a.router.inflight, 0);
  assert.deepEqual(a.state.data.inbox.map((x) => x.ctx.msgId), ['u1']);

  const b = setup({ router: { debounceMs: 20 } });
  let answer;
  b.router.peek = () => new Promise((r) => { answer = r; });
  const p2 = b.say('u2', '核对中的');
  while (!answer) await sleep(5);
  const drained = b.router.drain();
  answer({ updated: false });
  await drained;
  assert.ok(await settlesWithin(p2, 50));
  assert.equal(b.asked.length, 0);
  assert.deepEqual(b.state.data.inbox.map((x) => x.ctx.msgId), ['u2']);

  // 重启：用同一份磁盘状态起新的 router，重放不等
  const c = setup({ router: { debounceMs: 5000 }, state: a.state });
  await c.router.recover();
  for (let i = 0; i < 100 && c.asked.length === 0; i++) await sleep(10);
  assert.equal(c.asked.length, 1);
  assert.match(c.asked[0], /^\[系统：下面这条输入在 bot 重启前没处理完[\s\S]*等着的/);
});

test('等消息的同时把常驻 router 进程起好：只在空闲、已有会话、不换新会话时', async () => {
  const mk = (over = {}) => {
    const s = setup({ router: { debounceMs: 40, persistent: { enabled: true } } });
    Object.assign(s.state.data, over);
    s.warmed = [];
    s.router.launchSpec = async () => ({ key: 'k', args: [] });
    s.router.askPersistent = async (chatId, spec, input, io) => { s.warmed.push([chatId, input, io.warmOnly]); return null; };
    return s;
  };
  const a = mk({ sessions: { c1: 's1' } });
  await Promise.all([a.say('u1', '一'), a.say('u2', '二')]);
  assert.deepEqual(a.warmed, [['c1', '', true]], '一批只起一次');
  assert.equal(a.asked.length, 1);

  const b = mk({ sessions: {} });
  await b.say('u1', '没有会话');
  assert.deepEqual(b.warmed, []);

  const c = mk({ sessions: { c1: 's1' }, handover: { c1: { from: 's1' } } });
  await c.say('u1', '要换新会话');
  assert.deepEqual(c.warmed, []);

  const d = mk({ sessions: { c1: 's1' } });
  let open;
  const gate = new Promise((r) => { open = r; });
  d.router.ask = async (chatId, input) => { d.asked.push(input); await gate; return '<silent/>'; };
  const busy = d.router.enqueue('c1', '[任务结束 id=t1]', { kind: 'done' });
  const u = d.say('u1', '忙的时候');
  await sleep(80);
  assert.deepEqual(d.warmed, [], '正在处理一轮时不预热');
  open();
  await Promise.all([busy, u]);
  assert.equal(d.asked.length, 2);
});

test('等消息期间到的任务事件排在后面，不抢先开始；等着的全撤回了，任务事件马上开始', async () => {
  const { router, asked, say } = setup({ router: { debounceMs: 100 } });
  const u = say('u1', '我先说');
  await sleep(20);
  const done = router.enqueue('c1', '[任务结束 id=t1]', { kind: 'done' });
  await Promise.all([u, done]);
  assert.deepEqual(asked.map((a) => a.split('\n')[0]), ['[用户消息]', '[任务结束 id=t1]']);

  const u2 = say('u2', '算了');
  const done2 = router.enqueue('c1', '[任务结束 id=t2]', { kind: 'done' });
  await sleep(20);
  assert.equal(asked.length, 2, '还在为 u2 停着');
  router.recall('u2');
  assert.ok(await settlesWithin(Promise.all([u2, done2]), 500));
  assert.equal(asked.length, 3);
  assert.match(asked[2], /^\[任务结束 id=t2\]/);
});

test('撤回只认用户消息：查询结果等事件带着发起那一轮的 msgId，不会被当成那条撤掉', async () => {
  let open;
  const gate = new Promise((r) => { open = r; });
  const { router, asked } = setup({ router: { debounceMs: 0 }, raws: [async () => { await gate; return '<silent/>'; }] });
  const first = router.enqueue('c1', '[任务结束 id=t0]', { kind: 'done' });
  const lookup = router.enqueue('c1', '[查询结果 id=Q1]', { kind: 'lookup', msgId: 'u1', from: '' });
  assert.equal(router.recall('u1'), false);
  open();
  await Promise.all([first, lookup]);
  assert.match(asked[1], /^\[查询结果 id=Q1\]/);
});

test('同一个人前一批还在核对时又发了一批：后一批核对再快也排在前一批后面', async () => {
  const { router, asked, say } = setup({ router: { debounceMs: 20 } });
  let slow;
  router.peek = (id) => (id === 'a1' ? new Promise((r) => { slow = r; }) : Promise.resolve({ updated: false }));
  const a = say('a1', '前一批');
  while (!slow) await sleep(5); // a1 正在核对
  const b = say('b1', '后一批');
  const c = say('b2', '/foo'); // 带着 b1 立刻放行，b1 很快核对完
  await sleep(50);
  assert.equal(asked.length, 0, '前一批还没排进去，后一批也不排');
  slow({ updated: false });
  await Promise.all([a, b, c]);
  const all = asked.join('\n');
  assert.ok(all.indexOf('前一批') < all.indexOf('后一批') && all.indexOf('后一批') < all.indexOf('/foo'), all);
});

// ---- 飞书通道：用假的 SDK ----
test('飞书 messageState：撤回 / 删除、没改、改过（按收消息的规则整理文字）、查不到；其他错误照抛', async () => {
  const items = {
    d2: { code: 0, data: { items: [{ deleted: true }] } },
    d3: { code: 230110 },
    n1: { code: 0, data: { items: [{ updated: false, msg_type: 'text', body: { content: '{"text":"hi"}' } }] } },
    e1: { code: 0, data: { items: [{ updated: true, msg_type: 'text', body: { content: JSON.stringify({ text: '@_user_1 改过了 ' }) } }] } },
    none: { code: 0, data: { items: [] } },
  };
  class Client {
    constructor() {
      this.im = { v1: { message: { get: async ({ path: { message_id: id } }) => {
        if (id === 'd1') { const e = new Error('deleted'); e.response = { data: { code: 230110 } }; throw e; }
        if (id === 'boom') throw new Error('down');
        return items[id];
      } } } };
    }
  }
  const t = await feishuTransport({ feishu: { appId: 'a', appSecret: 's', domain: 'feishu' } }, { Client, Domain: { Feishu: 0, Lark: 1 } });
  assert.deepEqual(await t.messageState('d1'), { deleted: true });
  assert.deepEqual(await t.messageState('d2'), { deleted: true });
  assert.deepEqual(await t.messageState('d3'), { deleted: true });
  assert.deepEqual(await t.messageState('n1'), { updated: false });
  assert.deepEqual(await t.messageState('e1'), { updated: true, text: '改过了' });
  assert.equal(await t.messageState('none'), null);
  await assert.rejects(t.messageState('boom'), /down/);
});

test('飞书：订阅了撤回事件时，撤回交给 onMessage（recalled）', async () => {
  let handlers;
  const lark = {
    Client: class { constructor() { this.im = { v1: {} }; } },
    Domain: { Feishu: 0, Lark: 1 }, LoggerLevel: { info: 2 },
    EventDispatcher: class { register(h) { handlers = h; return this; } },
    WSClient: class { async start() {} },
  };
  const t = await feishuTransport({ feishu: { appId: 'a', appSecret: 's', domain: 'feishu' } }, lark);
  const got = [];
  await t.start((m) => got.push(m));
  await handlers['im.message.recalled_v1']({ message_id: 'm1', chat_id: 'c1', recall_type: 'message_owner' });
  await handlers['im.message.recalled_v1']({});
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, [{ recalled: true, messageId: 'm1', chatId: 'c1' }]);
});
