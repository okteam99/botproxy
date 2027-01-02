// owner 的有条件授权（「核实没问题就关掉」）能延续到核实结果回来的那一轮；不是他的原话、别的任务、别的动作、用过的、过期的都不算。
// 另外：为答复确认请求 / 观察员提醒先去查的，结果回来接着办那一件；任务结束后能接着原任务做，有次数上限；待决定清单没变时缩短。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-grants-')));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' });
const { Router } = await import('../src/router.mjs');
const { Workers } = await import('../src/workers.mjs');
const { git, createWorktree } = await import('../src/worktree.mjs');
const { quoteProblem } = await import('../src/grants.mjs');
const { noteList, pendingBlock } = await import('../src/digest.mjs');
const { ensureHome } = await import('../src/config.mjs');
ensureHome();

const SAID = '你核实一下，没问题就关掉';
const GRANT = (task = 'a', action = 'close', quote = '没问题就关掉') => `<grant task="${task}" action="${action}">${quote}</grant>`;
const CHECK = '<reply>我去核实</reply><lookup>核实</lookup>';
let seq = 0;

/** 真的关闭 / 合并逻辑 + 假的查询小兵和任务进程。a、b 两个任务的分支各有一个没合并的提交。 */
function rig(raws, { consult = false } = {}) {
  const root = path.join(tmp, `ws${++seq}`);
  const repo = path.join(root, 'proj');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  const tasks = {};
  for (const id of ['a', 'b']) {
    const worktree = createWorktree({ repo, worktreeRoot: path.join(root, '.wt'), id });
    fs.writeFileSync(path.join(worktree.path, `${id}.txt`), id);
    git(worktree.path, 'add', '.');
    git(worktree.path, 'commit', '-qm', `改 ${id}`);
    tasks[id] = { id, title: `任务${id}`, chatId: 'c1', owner: 'owner', anchor: `t-${id}`, mode: 'write', status: 'done', boss: true, project: repo, startedAt: 1, endedAt: 2, relayedAt: 3, worktree };
  }
  const state = { data: { sessions: {}, tasks, bindings: consult ? {} : { c1: repo }, consults: consult ? { c1: { name: '咨询' } } : {}, anchors: {}, inbox: [], pendingStarts: [], lookups: {}, closeSince: 1 }, save() {} };
  const cfg = {
    router: { tools: [], ackAfterSec: 999, timeoutSec: 30 }, feishu: { allowedOpenIds: ['owner'] }, autoUpdate: { enabled: false },
    worker: { workspaceRoot: root, defaultCwd: root, worktreeRoot: path.join(root, '.wt'), defaultEngine: 'claude', maxConcurrent: 6, maxPerProject: 3, timeoutMin: 5, approvalTimeoutMin: 1, resultMaxChars: 6000, claudeArgs: [], codexArgs: [], progressMin: [], digestMin: 0, closeRemindHours: 24 },
  };
  let router;
  const workers = new Workers(cfg, state, () => {}, (t, a) => router.approvalRequested(t, a), () => {}, () => {});
  const looks = [];
  workers.startLookup = (l) => { looks.push({ ...l, startedAt: Date.now() }); };
  workers.start = (s) => {
    const prev = tasks[s.resume];
    const base = s.slug || s.resume.replace(/-\d+$/, '');
    let id = base;
    for (let i = 2; tasks[id]; i++) id = `${base}-${i}`;
    if (prev) Object.assign(prev, { closedAt: Date.now(), closedBy: 'resumed' });
    return (tasks[id] = { id, title: s.title, chatId: s.chatId, owner: s.owner, mode: s.mode, engine: 'claude', project: repo, resumeOf: s.resume || undefined, worktree: prev?.worktree, status: 'running', startedAt: Date.now() + 1 });
  };
  const sent = [];
  router = new Router(cfg, state, workers, async (chatId, text, opts = {}) => { sent.push({ text, ...opts }); return `m${sent.length}`; });
  const asked = [];
  router.ask = async (chatId, input) => { asked.push(input); return raws.shift() ?? '<silent/>'; };
  let n = 0;
  const idle = async () => { do { while (router.inflight || router.merging.size) await new Promise((ok) => setTimeout(ok, 2)); await new Promise((ok) => setTimeout(ok, 5)); } while (router.inflight || router.merging.size); };
  return {
    router, workers, state, tasks, repo, sent, asked, looks, idle,
    say: (text, ctx = {}) => router.enqueue('c1', `[用户消息]\n${text}`, { msgId: `u${++n}`, senderId: 'owner', owner: true, userText: text, ...ctx }),
    found: async () => { await router.lookupDone(looks.shift(), { status: 'done', result: '查到了' }); await idle(); },
    finish: async (id) => { Object.assign(tasks[id], { status: 'done', endedAt: Date.now() }); await router.taskDone(tasks[id], '结果'); await idle(); },
    grants: () => state.data.grants || [],
  };
}
const CLOSE = '<close task="a" basis="提交内容都在 main"/>';

test('「核实没问题就关掉」：核实结果回来那一轮直接关，越过未了结的事，不再问；记录里有原话和依据', async () => {
  const r = rig([`${CHECK}${GRANT()}`, `<reply>核实过了</reply>${CLOSE}`]);
  await r.say(SAID);
  assert.match(r.sent.find((m) => m.replyTo === 't-a').text, /记下你的授权：核实没问题就关闭[\s\S]*只用一次[\s\S]*「没问题就关掉」/);
  assert.ok(!r.tasks.a.closedAt);
  await r.found();
  assert.match(r.asked[1], /【owner 已给的有条件授权】[^\n]*\n- a：关闭，原话「没问题就关掉」，还有 24 小时有效/);
  assert.equal(r.tasks.a.closedBy, 'grant');
  assert.deepEqual([r.tasks.a.closedGrant.quote, r.tasks.a.closedGrant.basis], ['没问题就关掉', '提交内容都在 main']);
  const said = r.sent.filter((m) => !m.replyTo?.startsWith('t-')).map((m) => m.text).join('\n');
  assert.match(said, /✓ 已关闭 a「任务a」。\n（你说过「没问题就关掉」，核实结果：提交内容都在 main。留下：分支 botproxy\/a 有 1 个提交/);
  assert.doesNotMatch(said, /仍要关闭吗/);
  assert.ok(r.grants()[0].usedAt);
  assert.equal(fs.existsSync(r.tasks.a.worktree.path), true); // 关闭不删没合并的东西
});

test('没有授权：查询回来时已了结的直接关；没了结的列清单问 owner，不强关', async () => {
  const r = rig([CHECK, '<close task="a" force="true" basis="我觉得行"/>', '<close task="a" force="true"/>', CHECK, '<close task="b"/>']);
  await r.say('看看 a');
  await r.found();
  assert.ok(!r.tasks.a.closedAt);
  const list = r.sent.find((m) => /仍要关闭吗/.test(m.text));
  assert.equal(list.mention, 'owner');
  await r.say('仍然关闭'); // 清单给他看过了，他说了才强关
  assert.equal(r.tasks.a.closedBy, 'user');
  git(r.repo, 'merge', '-q', '--no-ff', '-m', 'm', 'botproxy/b');
  await r.say('看看 b');
  await r.found();
  assert.equal(r.tasks.b.closedBy, 'router');
});

test('授权只认 owner 这一轮的原话：编的、改写的、否定的、疑问的都不记', () => {
  const ok = (said, quote, action = 'close', about = '') => assert.equal(quoteProblem(quote, said, action, about), '', `${said} / ${quote}`);
  const no = (said, quote, action = 'close', about = '') => assert.notEqual(quoteProblem(quote, said, action, about), '', `${said} / ${quote}`);
  ok(SAID, SAID);
  ok('核实没问题，不用问我直接关', '不用问我直接关');
  ok('websocket 那个你核实一下没问题关掉', '核实一下没问题关掉');
  ok('查清楚，可以的话合并上线', '可以的话合并上线', 'push');
  ok('查下 r5，没问题就同意', '没问题就同意', 'allow');
  no('看看 a 怎么样了', '没问题就关掉'); // 他没说过
  no('核实一下先别关掉', '核实一下先别关掉');
  no('先别合并到 main', '合并到 main', 'merge'); // 只截后半句
  no('不要直接关掉它', '直接关掉它');
  no('核实一下能不能关掉', '核实一下能不能关掉');
  no('核实完可以关掉了？', '核实完可以关掉了');
  no('关注一下相关问题', '关注一下相关问题');
  no('看下 r5 执行到哪一步', '看下 r5 执行到哪一步', 'allow'); // 只是提到
  no('昨天合并过 staging', '昨天合并过 staging', 'merge');
  no('合并没问题就可以关掉', '合并没问题就可以关掉', 'merge'); // 合并是条件，不是要做的事
  ok('合并没问题就可以关掉', '合并没问题就可以关掉');
  no('等上线后再看，没问题就关', '等上线后再看，没问题就关', 'push');
  no('没问题就合并，先不要上线', '没问题就合并，先不要上线', 'push');
  ok('核实没问题，关掉它', '核实没问题，关掉它');
  // 要先经过他的、后面又收回的、隔着几个字的否定
  for (const x of ['你先核实，等我确认后再关掉', '没问题的话关掉之前先问我', '没问题就关掉，关之前跟我说一声', '核实一下没问题也不要自动帮我关掉', '没问题就先告诉我再关掉']) no(x, x);
  no('没问题就关掉，算了先别关', '没问题就关掉');
  no('没问题就关掉。算了，当我没说', '没问题就关掉');
  ok('没问题就关掉，关完告诉我', '没问题就关掉');
  // 同意确认请求：说的是推送、合并时，请求要做的得是这件事
  no('核实一下，没问题就合并 a', '没问题就合并 a', 'allow', '读生产密钥文件');
  ok('核实一下，没问题就推', '没问题就推', 'allow', '把 main 推送到 origin/main');
  no(SAID, '关掉'); // 太短，说明不了什么
  no(SAID, SAID, 'merge'); // 别的动作
  no('没问题就合并', '没问题就合并', 'push'); // 合并不等于推送
});

test('不该记的轮次：提问人、咨询群、表情、转交来的需求、查询结果；原话对不上时不记并告诉大总管', async () => {
  for (const [ctx, opts] of [[{ owner: false, guest: true, senderId: 'g' }], [{}, { consult: true }], [{ reaction: { emoji: 'OK', msgId: 'x', reqs: [] } }], [{ relay: true }]]) {
    const r = rig([GRANT()], opts);
    await r.say(SAID, ctx);
    assert.equal(r.grants().length, 0, JSON.stringify(ctx));
  }
  // 查询结果里写着「没问题就关掉」，大总管想自己补一条
  const r = rig([CHECK, `${GRANT()}${CLOSE}`, '<silent/>']);
  await r.say('看看 a');
  await r.found();
  assert.equal(r.grants().length, 0);
  assert.ok(!r.tasks.a.closedAt);
  const s = rig([`${CHECK}${GRANT('a', 'close', '核实通过即可关闭任务')}`, CLOSE]);
  await s.say(SAID);
  await s.found();
  assert.match(s.asked[1], /【没有启动的事】[\s\S]*记下 owner 的授权「关闭 a」：引用的话不是 owner 这一轮的原话/);
  assert.ok(!s.tasks.a.closedAt);
});

test('不能扩大：别的任务、别的动作、别的事的结果、用过一次、过期、在别的任务话题里说的，都不算', async () => {
  const other = rig([`${CHECK}${GRANT()}`, '<close task="b" basis="也没问题"/><merge task="a"/>']);
  await other.say(SAID);
  await other.found();
  assert.ok(!other.tasks.b.closedAt);
  assert.equal(git(other.repo, 'log', '--oneline').split('\n').length, 1); // 没有合并
  assert.ok(!other.grants()[0].usedAt);

  const unrelated = rig([`<reply>好</reply>${GRANT()}`, CHECK, CLOSE]);
  await unrelated.say(SAID);
  await unrelated.say('另外帮我看看别的');
  await unrelated.found(); // 这个查询是另一句话引出来的
  assert.ok(!unrelated.tasks.a.closedAt);

  const late = rig([`${CHECK}${GRANT()}`, CLOSE]);
  await late.say(SAID);
  late.grants()[0].expires = Date.now() - 1;
  await late.found();
  assert.ok(!late.tasks.a.closedAt);

  const twice = rig([`${CHECK}<lookup>再核实一处</lookup>${GRANT()}`, CLOSE, CLOSE]);
  await twice.say(SAID);
  await twice.found();
  assert.ok(twice.tasks.a.closedAt);
  Object.assign(twice.tasks.a, { closedAt: undefined, closedBy: undefined });
  await twice.found();
  assert.ok(!twice.tasks.a.closedAt);

  const named = rig([GRANT('b', 'close', 'a 没问题就关掉'), GRANT('a', 'close', 'a 没问题就关掉')]);
  await named.say('核实下，a 没问题就关掉');
  assert.equal(named.grants().length, 0); // 点名的是 a
  await named.say('核实下，a 没问题就关掉');
  assert.equal(named.grants()[0].task, 'a');

  const both = rig([GRANT('a') + GRANT('b'), GRANT('a') + GRANT('b')]);
  await both.say(SAID);
  assert.deepEqual(both.grants().map((g) => g.task), ['a']); // 一句话不能记到两个任务上
  await both.say('你核实一下，两个都是没问题就关掉');
  assert.deepEqual(both.grants().slice(1).map((g) => g.task), ['a', 'b']);

  const thread = rig([GRANT('b')]);
  await thread.say(SAID, { taskId: 'a', kind: 'thread' });
  assert.equal(thread.grants().length, 0);
});

test('要有依据；授权之后才冒出来的待决事项、任务又因为别的事接着做了，都不能凭它关', async () => {
  const bare = rig([`${CHECK}${GRANT()}`, '<close task="a"/>']);
  await bare.say(SAID);
  await bare.found();
  assert.ok(!bare.tasks.a.closedAt);
  assert.ok(bare.sent.some((m) => /仍要关闭吗/.test(m.text)));

  const fresh = rig([`${CHECK}${GRANT()}`, CLOSE]);
  await fresh.say(SAID);
  fresh.tasks.a.waiting = '要不要回滚线上';
  await fresh.found();
  assert.ok(!fresh.tasks.a.closedAt);

  const resumed = rig([`${CHECK}${GRANT()}`, '<task resume="a" title="再改点">再改点</task>', CLOSE]);
  await resumed.say(SAID);
  await resumed.say('a 再改点东西');
  Object.assign(resumed.tasks['a-2'], { status: 'done', endedAt: Date.now(), anchor: 't-a' });
  await resumed.found();
  assert.ok(!resumed.tasks['a-2'].closedAt);
});

test('owner 改口「先别关」：授权作废；只是问一句「要不要关」不作废', async () => {
  const r = rig([`${CHECK}${GRANT()}`, '<reply>还在查</reply>', '<reply>好，不关</reply>', CLOSE]);
  await r.say(SAID);
  await r.say('a 要不要关掉？');
  assert.ok(!r.grants()[0].void);
  await r.say('a 先别关');
  assert.equal(r.grants()[0].void, 'owner 改口');
  await r.found();
  assert.ok(!r.tasks.a.closedAt);
});

test('改口的各种说法都作废；授权了合并并推送的，说「先别合并」也作废；他取消、自己关掉的任务不能再凭授权合并', async () => {
  for (const [action, quote, back] of [['push', '没问题就上线', 'a 先别合并'], ['close', '没问题就关掉', '刚才的授权收回'], ['merge', '没问题就合并', '取消 a，不做了'], ['close', '没问题就关掉', '等我看过再关']]) {
    const r = rig([GRANT('a', action, quote)]);
    await r.say(`核实一下，${quote}`);
    assert.equal(r.grants().length, 1, quote);
    await r.say(back);
    assert.ok(r.grants()[0].void, back);
  }
  for (const gone of [{ status: 'cancelled', closedAt: Date.now() + 9 }, { closedAt: Date.now() + 9999, closedBy: 'user' }, { status: 'failed' }]) {
    const r = rig([`${CHECK}${GRANT('a', 'merge', '没问题就合并')}`, '<merge task="a"/>']);
    await r.say('核实一下，没问题就合并');
    Object.assign(r.tasks.a, gone);
    await r.found();
    assert.ok(!fs.existsSync(path.join(r.repo, 'a.txt')), JSON.stringify(gone));
  }
});

test('核实后合并：授权只到合并时不推送；没有授权的合并照旧拦下', async () => {
  const r = rig([`${CHECK}${GRANT('a', 'merge', '没问题就合并')}`, '<reply>开始合并</reply><merge task="a" push="true"/>', '<reply>合好了</reply>']);
  await r.say('核实一下，没问题就合并');
  await r.found();
  assert.ok(fs.existsSync(path.join(r.repo, 'a.txt')));
  assert.match(r.asked[2], /^\[合并结果 任务=a[^\n]*状态=merged\][\s\S]*授权只到合并，没有推送/);
  const none = rig([CHECK, '<merge task="a"/>']);
  await none.say('看看 a');
  await none.found();
  assert.ok(!fs.existsSync(path.join(none.repo, 'a.txt')));
  assert.match(none.asked[2], /没有合并：这一轮不能发起合并/);
});

test('任务结束那一轮先派查询核实：结果回来能合并、关闭这个任务，别的任务不行', async () => {
  const busy = rig(['<lookup>核实 a</lookup>', '<merge task="a"/>']);
  await busy.finish('a');
  busy.tasks['a-2'] = { ...busy.tasks.a, id: 'a-2', resumeOf: 'a', status: 'running' }; // 核实期间又续接了
  await busy.found();
  assert.ok(!fs.existsSync(path.join(busy.repo, 'a.txt')));
  const shut = rig(['<lookup>核实 a</lookup>', '<merge task="a"/>']);
  await shut.finish('a');
  Object.assign(shut.tasks.a, { closedAt: Date.now(), closedBy: 'user' }); // 核实期间他自己关掉了
  await shut.found();
  assert.ok(!fs.existsSync(path.join(shut.repo, 'a.txt')));
  const r = rig(['<lookup>核实 a</lookup>', '<merge task="b"/><merge task="a"/>', '<close task="a"/>']);
  await r.finish('a');
  await r.found();
  assert.deepEqual(['a.txt', 'b.txt'].map((f) => fs.existsSync(path.join(r.repo, f))), [true, false]);
  assert.equal(r.tasks.a.closedBy, 'router');
});

test('确认请求：先派查询核实，结果回来再放行或去问；只对这一个请求有效，查的时候不算问过 owner', async () => {
  const r = rig(['<lookup>核实</lookup>', '<allow req="r2"/><allow req="r1"/>']);
  Object.assign(r.tasks.a, { status: 'running' });
  const p = r.workers.requestApproval(r.tasks.a, '清理旧分支');
  await r.idle();
  assert.equal(r.workers.approvals.get('r1').asked, undefined);
  r.workers.approvals.set('r2', { req: 'r2', taskId: 'b', chatId: 'c1', text: '删库', at: Date.now(), waiters: new Set() });
  await r.found();
  assert.equal((await p.promise).allow, true);
  assert.ok(r.workers.approvals.has('r2'));

  const ask = rig(['<lookup>核实</lookup>', '<reply>它要删生产表，同意吗？</reply>']);
  Object.assign(ask.tasks.a, { status: 'running' });
  ask.workers.requestApproval(ask.tasks.a, '删生产表');
  await ask.idle();
  await ask.found();
  assert.equal(ask.sent[0].mention, 'owner'); // 在主聊天流 @ 他，不是只留在话题里
  assert.equal(ask.workers.approvals.get('r1').asked, true);
});

test('确认请求：owner 说「核实没问题就同意」，查询回来直接放行那一个', async () => {
  const r = rig(['<reply>要推 main，同意吗？</reply>', `${CHECK}<grant req="r1" action="allow">没问题就同意</grant>`, '<allow req="r1"/>']);
  Object.assign(r.tasks.a, { status: 'running' });
  const p = r.workers.requestApproval(r.tasks.a, '推 main');
  await r.idle();
  await r.say('你先核实，没问题就同意');
  assert.ok(r.workers.approvals.has('r1'));
  await r.found();
  assert.equal((await p.promise).allow, true);
  assert.match(r.tasks.a.approved[0], /你说过「没问题就同意」/);
});

test('观察员提醒：先派查询，结果回来是误报就只在话题里记一句', async () => {
  const r = rig(['<lookup>看看它在干什么</lookup>', '<note>已核对，属于授权范围。</note>']);
  r.tasks.a.alertedAt = 5;
  await r.router.enqueue('c1', '[任务可能有问题 任务=a]', { taskId: 'a', kind: 'alert', alertedAt: 5 });
  await r.found();
  assert.deepEqual(r.sent.map((m) => [m.text, m.replyTo]), [['已核对，属于授权范围。', 't-a']]);
  assert.equal(r.tasks.a.alertedAt, undefined);
});

test('任务结束后接着原任务做：owner 交代的才行，连续 3 次后停下来；另开任务、不是他交代的不行', async () => {
  const go = (id) => `<reply>接着做</reply><task resume="${id}" title="继续">继续</task>`;
  const r = rig([go('a'), go('a-2'), go('a-3'), go('a-4'), go('a-4')]);
  await r.finish('a');
  for (const id of ['a-2', 'a-3', 'a-4']) { assert.equal(r.tasks[id]?.status, 'running', id); await r.finish(id); }
  assert.equal(r.tasks['a-5'], undefined);
  assert.match(r.sent.find((m) => /没有启动/.test(m.text)).text, /已经连续自动接着做了 3 次/);
  await r.say('接着做'); // 他说了话，重新数
  assert.deepEqual([r.tasks['a-5'].status, r.tasks['a-5'].autoSteps], ['running', undefined]);

  // 中间先派一次查询也照样计数
  const via = rig(Array.from({ length: 4 }, (_, i) => ['<lookup>查</lookup>', go(i ? `a-${i + 1}` : 'a')]).flat());
  for (const id of ['a', 'a-2', 'a-3', 'a-4']) { await via.finish(id); await via.found(); }
  assert.ok(via.tasks['a-4'] && !via.tasks['a-5']);

  const fresh = rig(['<task slug="c" mode="write" title="新活">新活</task>']);
  await fresh.finish('a');
  assert.equal(fresh.tasks.c, undefined);
  const other = rig([go('b')]);
  await other.finish('a');
  assert.equal(other.tasks['b-2'], undefined);
  const stopped = rig([go('a')]);
  Object.assign(stopped.tasks.a, { closedAt: 1, closedBy: 'auto' });
  Object.defineProperty(stopped.tasks.a, 'status', { value: 'cancelled' }); // 用户取消的
  await stopped.router.taskDone(stopped.tasks.a, '');
  assert.equal(stopped.tasks['a-2'], undefined);
  const guest = rig([go('a')]);
  guest.tasks.a.boss = false;
  await guest.finish('a');
  assert.equal(guest.tasks['a-2'], undefined);
});

test('待决定清单：完整列出时记下来附给大总管；缩短的那一行不覆盖它；隔久了要求完整再列', () => {
  const now = Date.now();
  const last = {};
  noteList(last, '改好了。\n\n待你决定：\n1. 合并 fix-a（建议合并）\n2. 推送 r7（建议同意）', now - 60 * 60_000);
  const b = pendingBlock(last, { now });
  assert.match(b, /【你上次完整列出的待决定清单】（1 小时 0 分钟前[^\n]*只写一行，编号沿用[^\n]*\n待你决定：\n1\. 合并 fix-a（建议合并）\n2\. 推送 r7（建议同意）$/);
  const { pend } = last;
  noteList(last, '查完了。\n待你决定（未变）：1 合并 fix-a；2 推送 r7', now);
  assert.deepEqual([last.pend, last.listAt], [pend, now]); // 编号以最近说的这份为准
  noteList(last, '步骤：\n1. 先停\n2. 再起', now);
  assert.equal(last.pend, pend); // 别的编号清单不是待决定清单
  assert.match(pendingBlock(last, { now: now + 4 * 3600_000 }), /就完整再列一遍/);
  assert.equal(pendingBlock(last, { now: now + 25 * 3600_000 }), '');
});
