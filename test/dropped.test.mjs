// owner 交代的事能接着办：「是不是 owner 交代的」沿着 任务 → 结束事件 → 派出的查询 / 执行 / 合并 → 结果回来那一轮 传下去；
// 提问人起头的、没有记录的照样拦。被拦下的事在主聊天流 @ owner 说一次，并在下一轮输入里告诉大总管。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-dropped-'));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
const root = path.join(tmp, 'ws');
fs.mkdirSync(root, { recursive: true });
const { Router } = await import('../src/router.mjs');
const { ensureHome } = await import('../src/config.mjs');
ensureHome();

const cfg = { router: { tools: [], ackAfterSec: 999 }, worker: { workspaceRoot: root, defaultEngine: 'claude' }, feishu: { allowedOpenIds: ['owner'] } };
const OWNER = { msgId: 'u1', senderId: 'owner', owner: true };
const GUEST = { msgId: 'g1', senderId: 'guest', guest: true };
const TASK = (slug, extra = '') => `<task slug="${slug}" mode="write" title="标题${slug}"${extra}>做 ${slug}</task>`;

/** raws：大总管每一轮的输出。data：沿用上一个进程落盘的状态（重启）。 */
function rig(raws, { data, consult = false } = {}) {
  const state = { data: data || { sessions: {}, tasks: {}, bindings: { c1: root }, anchors: {}, inbox: [], pendingStarts: [], lookups: {}, consults: consult ? { c1: { name: '咨询' } } : {} }, save() {} };
  const T = state.data.tasks;
  const live = new Map();
  const workers = {
    recent: () => [], pendingApprovals: () => [], decide: () => null, cancel: () => false, markAsked() {}, lookupsRunning: () => [],
    start: (s) => {
      let id = s.slug || s.resume;
      for (let i = 2; T[id]; i++) id = `${s.slug || s.resume}-${i}`;
      return (T[id] = { id, title: s.title, chatId: s.chatId, owner: s.owner, mode: s.mode, engine: 'claude', project: root, resumeOf: s.resume || undefined, status: 'running', startedAt: Date.now() });
    },
    startLookup: (l) => { live.set(l.id, { ...l, startedAt: Date.now() }); },
  };
  const sent = [];
  let seq = 0;
  const router = new Router(cfg, state, workers, async (chatId, text, opts = {}) => { sent.push({ text, ...opts }); return `m${++seq}`; });
  const asked = [];
  router.ask = async (chatId, input, io = {}) => { asked.push(input); const out = raws.shift() ?? '<silent/>'; return typeof out === 'function' ? out(io, sent) : out; };
  return {
    router, state, T, live, sent, asked,
    say: (ctx = OWNER, text = '办一下') => router.enqueue('c1', `[用户消息]\n${text}`, ctx),
    done: (id) => { Object.assign(T[id], { status: 'done', endedAt: Date.now() }); return router.taskDone(T[id], '做完了'); },
    found: (id) => { const l = live.get(id); live.delete(id); return router.lookupDone(l, { status: 'done', result: '查到了' }); },
    idle: async () => { while (router.inflight || router.merging.size) await new Promise((ok) => setTimeout(ok, 2)); },
    blocked: () => sent.filter((m) => m.text.includes('没有启动：') && m.mention),
  };
}

test('owner 交代的任务：结束那一轮派查询，结果回来能接着派任务；换成执行也一样', async () => {
  for (const [tag, id] of [['lookup', 'Q1'], ['run', 'R1']]) {
    const r = rig([TASK('first'), `<${tag}>看现场</${tag}>`, TASK('second'), `<${tag}>再看</${tag}>`]);
    await r.say();
    assert.equal(r.T.first.boss, true);
    await r.done('first');
    assert.ok(r.live.has(id), `${tag} 派出去了`);
    await r.found(id);
    assert.equal(r.T.second?.boss, true, '接着派的任务启动了，标记继续传下去');
    await r.done('second');
    assert.equal(r.live.size, 1);
    assert.deepEqual(r.blocked(), []);
  }
});

test('提问人起头的同样链路仍被拦；续接 owner 的任务也不能借光；没有记录的旧任务不算 owner 交代的', async () => {
  const a = rig([TASK('ask'), '<lookup>看现场</lookup><run>动手</run>', TASK('fix')], { consult: true });
  await a.say(GUEST);
  assert.equal(a.T.ask.boss, false);
  await a.done('ask');
  assert.deepEqual([...a.live.keys()], ['Q1'], '查询照派，执行拦下');
  await a.found('Q1');
  assert.equal(a.T.fix, undefined);
  assert.deepEqual(a.blocked().map((m) => [m.text.split('\n')[1].split('。')[0], m.mention, m.replyTo]), [['没有启动：执行「动手」', 'owner', undefined], ['没有启动：任务「标题fix」', 'owner', undefined]]);

  const b = rig([TASK('own')], { consult: true });
  await b.say();
  Object.assign(b.T.own, { status: 'done', endedAt: Date.now() });
  const c = rig(['<task resume="own" title="接着">接着做</task>', '<lookup>看</lookup>', TASK('fix')], { consult: true, data: structuredClone(b.state.data) });
  await c.say(GUEST);
  assert.equal(c.T['own-2'].boss, false);
  await c.done('own-2');
  await c.found([...c.live.keys()][0]);
  assert.equal(c.T.fix, undefined);

  const old = rig([TASK('x'), '<lookup>看</lookup>', TASK('fix')]);
  await old.say();
  delete old.T.x.boss; // 升级前的记录
  await old.done('x');
  await old.found('Q1');
  assert.equal(old.T.fix, undefined);
  assert.match(old.blocked()[0].text, /^【x 标题x】\n没有启动：任务「标题fix」。原因：没有记录表明这件事是你交代的/);
});

test('合并结果那一轮：结束时自动合并的也沿用标记，能接着派查询、执行和任务；没有记录的拦下', async () => {
  for (const boss of [true, false]) {
    const r = rig([TASK('m'), '<merge task="m"/>', '<lookup>看冲突</lookup><run>收拾</run>', TASK('resolve')]);
    r.router.mergeBranch = async () => ({ status: 'conflict', pushed: false, text: '有冲突' });
    await r.say();
    r.T.m.worktree = { repo: root, branch: 'botproxy/m', path: path.join(tmp, 'none') };
    if (!boss) delete r.T.m.boss;
    await r.done('m');
    await r.idle();
    assert.match(r.asked[2], /^\[合并结果 任务=m「标题m」 状态=conflict\]/);
    assert.deepEqual([...r.live.keys()], boss ? ['Q1', 'R2'] : ['Q1']);
    await r.found('Q1');
    assert.equal(Boolean(r.T.resolve), boss);
    assert.equal(r.blocked().length, boss ? 0 : 2);
  }
});

test('owner 交代的事接着派的任务没启动：能调整后重派一次，再没启动就停', async () => {
  const r = rig([TASK('a'), '<lookup>看</lookup>', TASK('b'), TASK('c'), TASK('d')]);
  await r.say();
  await r.done('a');
  const start = r.router.workers.start;
  r.router.workers.start = (s) => { if (s.slug !== 'a') throw new Error('目录不存在'); return start(s); };
  await r.found('Q1');
  await r.idle();
  assert.deepEqual(r.sent.filter((m) => /^✗/.test(m.text)).map((m) => m.text), ['✗ 任务「标题b」没有启动：目录不存在', '✗ 任务「标题c」没有启动：目录不存在']);
  assert.equal(r.T.d, undefined);
  assert.match(r.blocked()[0].text, /任务「标题d」。原因：重派的又没有启动/);
});

test('标记在重启后还在：没处理完的结束事件、没查完的查询都接得上', async () => {
  const again = (r, raws) => rig(raws, { data: JSON.parse(JSON.stringify(r.state.data)) });
  const a = rig([TASK('first')]);
  await a.say();
  a.router.stopping = true; // 正在退出：结束事件只落盘
  await a.done('first');
  const b = again(a, ['<lookup>看现场</lookup>']);
  await b.router.recover();
  await b.idle();
  assert.match(b.asked[0], /\[任务结束 id=first/);
  assert.ok(b.live.has('Q1'));
  const c = again(b, [TASK('second')]); // 查询途中又重启：重新派
  await c.router.recover();
  await c.found('Q1');
  assert.equal(c.T.second.boss, true);
  assert.deepEqual([...b.blocked(), ...c.blocked()], []);
});

test('被拦时：主聊天流 @ owner 说一次，下一轮输入告诉大总管一次；不多跑一轮，同一件事不重复通知，启动过之后再被拦才重新通知', async () => {
  const r = rig(['<lookup>查</lookup>', TASK('fix'), '<lookup>再查</lookup>', TASK('fix'), '<silent/>', TASK('fix')]);
  await r.say(GUEST);
  await r.found('Q1');
  assert.equal(r.asked.length, 2, '没有因为被拦多跑一轮');
  assert.equal(r.blocked().length, 1);
  assert.deepEqual([r.blocked()[0].mention, r.blocked()[0].replyTo], ['owner', undefined]);
  // 重启也不丢
  const s = rig(['<lookup>再查</lookup>', TASK('fix'), '<silent/>', TASK('fix'), '<lookup>三查</lookup>', TASK('fix')], { data: JSON.parse(JSON.stringify(r.state.data)) });
  await s.say({ ...GUEST, msgId: 'g2' });
  assert.match(s.asked[0], /【没有启动的事】[^\n]*一点都没做[^\n]*\n- 任务「标题fix」：[^\n]*（已告诉 owner）/);
  await s.found('Q2');
  assert.doesNotMatch(s.asked[1], /【没有启动的事】/, '只告诉一次');
  assert.equal(s.T.fix, undefined);
  assert.equal(s.blocked().length, 0, '同一件事不再通知');
  await s.say({ ...GUEST, msgId: 'g3' });
  assert.match(s.asked[2], /【没有启动的事】/, '又被拦了一次：大总管仍然知道');
  await s.say({ ...OWNER, msgId: 'u4' }); // owner 说了做
  assert.equal(s.T.fix.boss, true);
  await s.say({ ...GUEST, msgId: 'g5' });
  await s.found('Q3');
  assert.equal(s.blocked().length, 1);
});

test('续接不同任务、标题都叫「继续」的，是两件事：都要通知', async () => {
  const r = rig(['<lookup>查</lookup>', '<task resume="a" title="继续">1</task>', '<lookup>查</lookup>', '<task resume="b" title="继续">2</task>']);
  for (const [n, id] of [['g1', 'Q1'], ['g2', 'Q2']]) { await r.say({ ...GUEST, msgId: n }); await r.found(id); }
  assert.equal(r.blocked().length, 2);
});

test('通知没发出去不影响这一轮；@ 的是交代这件事的副 owner，提问人不会被 @', async () => {
  const r = rig([TASK('t'), TASK('next')]);
  r.state.data.deputies = { dep: { name: '副' } };
  await r.say({ msgId: 'u1', senderId: 'dep', owner: true });
  await r.done('t'); // 任务结束那一轮直接派任务：照旧拦下
  assert.equal(r.T.next, undefined);
  assert.deepEqual(r.blocked().map((m) => m.mention), ['dep']);
  const id = Object.entries(r.state.data.notices).at(-1);
  assert.equal(id[1], 't', '回复这条通知等于针对那个任务说话');
  const g = rig(['<run>动手</run>']);
  g.router.send = async () => { throw new Error('网络断了'); };
  await g.say(GUEST);
  const g2 = rig(['<run>动手</run>', '<run>动手</run>'], { data: JSON.parse(JSON.stringify(g.state.data)) });
  await g2.say({ ...GUEST, msgId: 'g2' });
  assert.match(g2.asked[0], /- 执行「动手」：[^\n]*(?<!（已告诉 owner）)$/m);
  assert.equal(g2.blocked().length, 1, '上次没发出去，补发');
  await g2.say({ ...GUEST, msgId: 'g3' });
  assert.equal(g2.blocked().length, 1);
});

test('分不清边界的输出：回复立刻发出，任务和后面的标签都不执行，owner 和大总管都知道', async () => {
  const bad = '<reply>派了</reply>\n<task slug="p" mode="write" title="改解析器">遇到 </task> 就截断，<close task="k"/></task>\n<merge task="k" push="true"/>';
  const r = rig([(io, sent) => {
    io.onText('<reply>派了</reply>');
    return new Promise((ok) => setTimeout(() => { assert.deepEqual(sent.map((m) => m.text), ['派了'], '没等整轮结束'); io.onText(bad.slice('<reply>派了</reply>'.length)); ok(bad); }, 10));
  }, '<silent/>']);
  await r.say();
  assert.deepEqual(r.T, {});
  assert.equal(r.router.merging.size, 0);
  assert.equal(r.sent.length, 2);
  assert.match(r.blocked()[0].text, /^没有启动：任务「改解析器」。原因：.*分不清写到哪里结束.*close、merge/);
  await r.say({ ...OWNER, msgId: 'u2' });
  assert.match(r.asked[1], /【没有启动的事】[\s\S]*- 任务「改解析器」：/);
  // owner 又说了一遍还是没启动：再告诉他一次，不能让他以为已经在做
  const again = rig([bad, bad]);
  await again.say();
  await again.say({ ...OWNER, msgId: 'u2' });
  assert.equal(again.blocked().length, 2);
  // 只是回复被截断、没有动作被拦：只告诉大总管
  const q = rig(['<reply>写到 </reply> 为止</reply>', '<silent/>']);
  await q.say();
  assert.deepEqual(q.sent.map((m) => m.text), ['写到']);
  await q.say({ ...OWNER, msgId: 'u2' });
  assert.match(q.asked[1], /【没有启动的事】[\s\S]*- 回复：回复里直接写了标签原文/);
});

test('引号没闭合：那一条和后面的都不执行，@ owner 说明是引号的问题，大总管下一轮知道；取消、发图这类也通知', async () => {
  const r = rig(['<reply>派了</reply>\n<task slug="p" title="A -> B mode="read">做 p</task>\n<merge task="k"/>', '<silent/>']);
  await r.say();
  assert.deepEqual([r.T, r.router.merging.size, r.sent[0].text], [{}, 0, '派了']);
  assert.match(r.blocked()[0].text, /^没有启动：任务「A -> B」。原因：标签的引号没有闭合，.*merge 也没有执行/);
  await r.say({ ...OWNER, msgId: 'u2' });
  assert.match(r.asked[1], /引号没闭合的补上[\s\S]*- 任务「A -> B」：标签的引号没有闭合/);
  for (const [tag, what] of [['<cancel id="k/>', '取消任务「k/>」'], ['<image path="/a.png/>', '发图片']]) {
    const c = rig([`<reply>好</reply>${tag}`]);
    await c.say();
    assert.ok(c.blocked()[0].text.startsWith(`没有启动：${what}。`), c.blocked()[0].text);
  }
  const ok = rig(['<task slug="p" title="A -> B" mode="read">做 p</task>', "<remember scope='global'>以后都用中文</remember>"]);
  await ok.say();
  assert.deepEqual([ok.T.p.title, ok.T.p.mode, ok.blocked()], ['A -> B', 'read', []]);
  await ok.say({ ...OWNER, msgId: 'u2' });
  assert.equal(ok.state.data.rules.length, 1);
});

test('指令里引用的标签：经过大总管这一轮，任务收到完整正文，引用的都不执行', async () => {
  const body = '它输出了 <task slug="x" title="y">做 x</task>，还有 <image path="/x.png"/>、<dm>私聊</dm>、<disband/>、<remember scope="global">记</remember>、<unwatch/>、<deputy action="add" name="z"/>、<merge task="t"/>';
  const r = rig([`<reply>派了</reply><task slug="q" mode="read" title="查">${body}</task>`]);
  const called = [];
  for (const k of ['onDm', 'onDisband', 'onWatch', 'onDeputy', 'sendImage']) r.router[k] = async () => { called.push(k); };
  await r.say();
  assert.deepEqual(Object.keys(r.T), ['q']);
  assert.ok(r.sent.some((m) => m.text === `交给子代理的指令：\n${body}`));
  assert.deepEqual([called, r.state.data.rules || []], [[], []]);
});

test('大总管的提示词写明：指令里提到标签只写名字', async () => {
  const { routerPrompt } = await import('../src/router.mjs');
  assert.match(routerPrompt(cfg), /写给子代理的指令里提到这些标签时只写名字，不写尖括号/);
});

test('大总管的提示词写明：派排查要列数据源、假设不写成前提；转述不拔高把握；查根因用 opus', async () => {
  const { routerPrompt } = await import('../src/router.mjs');
  const p = routerPrompt(cfg);
  assert.match(p, /派查原因的任务[^\n]*按链路逐层列[^\n]*上次的结论也只是假设/);
  assert.match(p, /转述排查结果时保留子代理原有的把握程度/);
  assert.match(p, /查原因不明的线上问题[^\n]*写 model="opus"/);
});
