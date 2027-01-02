// 后台查询小兵（<lookup>）：解析、派发、结果回到发起的位置、超时 / 失败 / 并发上限、只读判定、重启。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/worktree.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-lookup-'));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
process.env.CLAUDE_CONFIG_DIR = tmp;
// 假的 claude：把收到的参数记下来，按指令里的关键字决定行为
const bin = path.join(tmp, 'bin');
const argLog = path.join(tmp, 'args.log');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
if (process.argv.includes('--input-format') && process.argv.includes('--no-session-persistence')) {
  if (!process.env.FAKE_MCP) process.exit(0);
  const mcpServers = JSON.parse(process.env.FAKE_MCP);
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { request_id } = JSON.parse(line);
    console.log(JSON.stringify({ type: 'control_response', response: { request_id, subtype: 'success', response: { mcpServers } } }));
  });
  return;
}
const fs = require('node:fs');
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const config = process.argv.includes('--mcp-config') ? JSON.parse(fs.readFileSync(3, 'utf8')) : undefined;
  fs.appendFileSync(${JSON.stringify(argLog)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input, config }) + '\\n');
  if (input.includes('HANG')) return setInterval(() => {}, 1000);
  if (input.includes('FAIL')) { process.stderr.write('boom'); process.exit(2); }
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'foo' } }] } });
  out({ type: 'result', is_error: false, result: '答案：' + input.split('\\n')[0], session_id: 's1' });
});
`, { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const root = path.join(tmp, 'ws');
fs.mkdirSync(path.join(root, 'proj'), { recursive: true });

const { parseRouterOutput } = await import('../src/parse.mjs');
const { Router } = await import('../src/router.mjs');
const { Workers } = await import('../src/workers.mjs');
const { paths, ensureHome } = await import('../src/config.mjs');
ensureHome();

// ---------- 解析 ----------
test('解析 <lookup>：一轮可以有多个，cwd 可省略', () => {
  const r = parseRouterOutput('<reply>我查一下</reply><lookup cwd="/workspace/a">查 x 在哪里定义\n汇报文件和行号</lookup><lookup>查 y</lookup><lookup>  </lookup>');
  assert.equal(r.reply, '我查一下');
  assert.deepEqual(r.lookups, [{ prompt: '查 x 在哪里定义\n汇报文件和行号', cwd: '/workspace/a' }, { prompt: '查 y', cwd: '' }]);
  assert.deepEqual(r.tasks, []);
  assert.deepEqual(parseRouterOutput('<lookup>只有查询</lookup>').reply, ''); // 有标签时标签外不当回复
});

// ---------- router ----------
const cfg = { router: { tools: [], ackAfterSec: 999 }, worker: { workspaceRoot: root, defaultEngine: 'claude' }, feishu: { allowedOpenIds: ['owner'] } };

/** raws：每一轮 router 的输出，按顺序取。 */
function setup(raws, { tasks = {}, limit = 99, maxChain = 3 } = {}) {
  const state = { data: { sessions: {}, tasks, bindings: { c1: path.join(root, 'proj') }, anchors: {}, inbox: [], pendingStarts: [], lookups: {} }, save() {} };
  const started = [];
  const running = new Map();
  const workers = {
    lookupCfg: { maxChain },
    recent: () => [], pendingApprovals: () => [], decide: () => null, cancel: () => false, markAsked() {},
    start: () => { throw new Error('不该派任务'); },
    lookupsRunning: (chatId) => [...running.values()].filter((l) => l.chatId === chatId),
    startLookup: (l) => {
      if (running.size >= limit) throw new Error(`同时运行的查询已达上限 ${limit}`);
      const lk = { ...l, startedAt: Date.now() - 42_000 };
      started.push(lk); running.set(l.id, lk);
      return lk;
    },
  };
  const sent = [];
  let seq = 0;
  const send = async (chatId, text, opts = {}) => { sent.push({ text, ...opts }); return `m${++seq}`; };
  const router = new Router(cfg, state, workers, send);
  const asked = [];
  const queue = [].concat(raws);
  router.ask = async (chatId, input) => { asked.push(input); return queue.shift() ?? '<silent/>'; };
  const finish = (id, status = 'done', result = '查到了') => { const lk = running.get(id); running.delete(id); return router.lookupDone({ ...lk, endedAt: lk.startedAt + 42_000 }, { status, result }); };
  return { router, state, sent, asked, started, finish, workers };
}

test('派 lookup：本轮立即结束，只发那句回复，不开话题不发通知；状态里能看到正在跑的查询', async () => {
  const { router, state, sent, asked, started } = setup(['<reply>我查一下</reply><lookup>查登录在哪里实现，汇报文件和行号</lookup>', '<reply>嗯</reply>']);
  await router.enqueue('c1', '[用户消息]\n登录在哪实现的', { msgId: 'u1', senderId: 'owner', owner: true });
  assert.deepEqual(sent, [{ text: '我查一下', replyTo: 'u1', quote: true }]);
  assert.equal(started.length, 1);
  assert.deepEqual({ id: started[0].id, chatId: started[0].chatId, cwd: started[0].cwd }, { id: 'Q1', chatId: 'c1', cwd: path.join(root, 'proj') });
  assert.deepEqual(state.data.tasks, {});
  assert.deepEqual(state.data.anchors, {});
  assert.equal(router.inflight, 0); // 这一轮已经结束，队列空着
  assert.doesNotMatch(asked[0], /【后台查询】/);
  // 查询还在跑时，同群的下一条消息照常处理，并且看得到正在跑的查询
  await router.enqueue('c1', '[用户消息]\n在吗', { msgId: 'u2', owner: true });
  assert.match(asked[1], /【后台查询】[^\n]*\n- Q1 已运行 \d+s：查登录在哪里实现/);
  assert.deepEqual(sent[1], { text: '嗯', replyTo: 'u2', quote: true });
});

test('结果事件入队，回复引用发起查询的那条用户消息', async () => {
  const { router, state, sent, asked, finish } = setup(['<reply>我查一下</reply><lookup cwd="' + root + '">查 A</lookup><lookup>查 B</lookup>', '<reply>A 在 a.mjs 第 3 行</reply>']);
  await router.enqueue('c1', '[用户消息]\n查一下', { msgId: 'u1', senderId: 'owner', owner: true });
  assert.deepEqual(Object.keys(state.data.lookups), ['Q1', 'Q2']);
  await finish('Q1');
  assert.match(asked[1], /^\[查询结果 id=Q1 状态=done 用时=42s 指令=「查 A」\]\n查到了/);
  assert.match(asked[1], /【后台查询】[\s\S]*- Q2 /); // 另一个还在跑
  assert.deepEqual(sent[1], { text: 'A 在 a.mjs 第 3 行', replyTo: 'u1', quote: true });
  assert.deepEqual(Object.keys(state.data.lookups), ['Q2']);
  assert.deepEqual(state.data.inbox, []);
});

test('话题里发起的查询回在话题里', async () => {
  // 不属于任务的话题
  const a = setup(['<reply>查一下</reply><lookup>查</lookup>', '<reply>结果</reply>']);
  await a.router.enqueue('c1', '[用户消息]\n?', { msgId: 'u1', replyTo: 'root1', owner: true });
  await a.finish('Q1');
  assert.deepEqual(a.sent, [{ text: '查一下', replyTo: 'root1' }, { text: '结果', replyTo: 'root1' }]);
  // 任务的话题：只回话题，不在主聊天流 @ 人
  const tasks = { t1: { id: 't1', title: '任务', anchor: 'a1', chatId: 'c1', owner: 'owner' } };
  const b = setup(['<reply>查一下</reply><lookup>查</lookup>', '<reply>结果</reply>'], { tasks });
  await b.router.enqueue('c1', '[用户在任务 t1 的话题里说]\n?', { taskId: 't1', kind: 'thread', msgId: 'u1', owner: true });
  await b.finish('Q1');
  assert.deepEqual(b.sent, [{ text: '查一下', replyTo: 'a1' }, { text: '结果', replyTo: 'a1' }]);
  // 用户回复任务通知时发起的：和那一轮一样，引用他那条消息并抄一份到话题
  const c = setup(['<lookup>查</lookup>', '<reply>结果</reply>'], { tasks });
  await c.router.enqueue('c1', '[用户回复了任务 t1 的通知]\n?', { taskId: 't1', kind: 'notice', msgId: 'u9', userMsgId: 'u9', userInThread: false, owner: true });
  await c.finish('Q1');
  assert.deepEqual(c.sent, [{ text: '结果', replyTo: 'u9', quote: true }, { text: '结果', replyTo: 'a1' }]);
  // 提问人在话题里发起的：回进他那条消息的话题
  const d = setup(['<lookup cwd="' + root + '">查</lookup>', '<reply>结果</reply>']);
  await d.router.enqueue('c1', '[提问人 小王说]\n?', { msgId: 'u3', guest: true, userInThread: true });
  await d.finish('Q1');
  assert.deepEqual(d.sent, [{ text: '结果', replyTo: 'u3', quote: false }]);
});

test('失败、超时也有事件', async () => {
  const { router, sent, asked, finish } = setup(['<lookup>查 A</lookup><lookup>查 B</lookup>', '<reply>没查成</reply>', '<reply>超时了</reply>']);
  await router.enqueue('c1', '[用户消息]\n查', { msgId: 'u1', owner: true });
  await finish('Q1', 'failed', 'boom');
  await finish('Q2', 'timeout', '查询超过 300 秒被中止');
  assert.match(asked[1], /^\[查询结果 id=Q1 状态=failed [^\n]*\]\nboom/);
  assert.match(asked[2], /^\[查询结果 id=Q2 状态=timeout [^\n]*\]\n查询超过 300 秒/);
  assert.deepEqual(sent.map((m) => m.text), ['没查成', '超时了']);
});

test('并发上限：超出的不启动，并以事件告诉 router', async () => {
  const { router, state, sent, asked, started } = setup(['<reply>查一下</reply><lookup>查 A</lookup><lookup>查 B</lookup>', '<reply>B 暂时没查</reply>'], { limit: 1 });
  await router.enqueue('c1', '[用户消息]\n查', { msgId: 'u1', owner: true });
  await router.drain();
  assert.deepEqual(started.map((l) => l.id), ['Q1']);
  assert.match(asked[1], /^\[查询结果 id=Q2 状态=未启动 指令=「查 B」\]\n没有启动：同时运行的查询已达上限 1/);
  assert.deepEqual(sent[1], { text: 'B 暂时没查', replyTo: 'u1', quote: true });
  assert.deepEqual(Object.keys(state.data.lookups), ['Q1']);
});

test('cwd 不合法（未启动）同样有事件', async () => {
  const { router, asked, workers } = setup(['<lookup cwd="/etc">查</lookup>', '<reply>查不了</reply>']);
  workers.startLookup = () => { throw new Error('工作目录必须在 /ws 之下：/etc'); };
  await router.enqueue('c1', '[用户消息]\n查', { msgId: 'u1', owner: true });
  await router.drain();
  assert.match(asked[1], /状态=未启动[^\n]*\n没有启动：工作目录必须在/);
});

test('提问人起头的查询，结果的这一轮：可以再派 lookup，不许派 task；连续追查有上限', async () => {
  const again = '<reply>再查一下</reply><lookup>追查</lookup><task slug="fix-it" mode="write" title="修掉">改</task>';
  const { router, sent, started, finish } = setup(['<lookup>查</lookup>', again, '<lookup>追查2</lookup>', '<lookup>追查3</lookup>'], { maxChain: 1 });
  await router.enqueue('c1', '[提问人 小王说]\n查', { msgId: 'u1', senderId: 'g1', guest: true });
  await finish('Q1');
  assert.deepEqual(started.map((l) => l.id), ['Q1', 'Q2']); // 追查派出去了
  assert.deepEqual(sent[0], { text: '再查一下', replyTo: 'u1', quote: true });
  // 任务没派（workers.start 会抛错）：在主聊天流 @ owner 说明
  assert.match(sent[1].text, /^没有启动：任务「修掉」。原因：.*需要主人或副 owner 说一声/);
  assert.deepEqual([sent[1].mention, sent[1].replyTo], ['owner', undefined]);
  await finish('Q2'); // 第 2 次追查超过上限 1：不派，直接告诉用户
  assert.equal(started.length, 2);
  assert.match(sent[2].text, /^没有启动：查询「追查2」。原因：已经连续接着查 \/ 做了 1 次/);
  assert.deepEqual([sent[2].mention, sent[2].replyTo], ['owner', undefined]);
});

test('进度检查、概况的轮次不派查询；确认请求、观察员提醒的轮次可以先查清', async () => {
  const tasks = { t1: { id: 't1', title: '任务', anchor: 'a1', chatId: 'c1', owner: 'owner' } };
  for (const [ctx, n] of [[{ taskId: 't1', kind: 'approval', approvalReq: 'r1' }, 1], [{ taskId: 't1', kind: 'alert' }, 1], [{ taskId: 't1', kind: 'progress' }, 0], [{ kind: 'digest' }, 0]]) {
    const { router, started } = setup(['<lookup>查</lookup>'], { tasks });
    await router.enqueue('c1', '[事件]', ctx);
    assert.equal(started.length, n, ctx.kind);
  }
});

test('重启：没查完的自动重派一次，再被打断就告诉用户；退出过程中派的查询留到重启后', async () => {
  const origin = { msgId: 'u1', senderId: 'owner', from: '', depth: 0 };
  const a = setup(['<reply>查到了</reply>']);
  a.state.data.lookups = { Q7: { id: 'Q7', chatId: 'c1', prompt: '查 A', cwd: root, origin, at: 1 } };
  await a.router.recover();
  assert.deepEqual(a.started.map((l) => [l.id, l.prompt]), [['Q7', '查 A']]);
  assert.equal(a.state.data.lookups.Q7.restarts, 1);
  await a.finish('Q7');
  assert.deepEqual(a.sent, [{ text: '查到了', replyTo: 'u1', quote: true }]);

  const b = setup(['<reply>查询被打断了</reply>']);
  b.state.data.lookups = { Q7: { id: 'Q7', chatId: 'c1', prompt: '查 A', cwd: root, origin, at: 1, restarts: 1 } };
  await b.router.recover();
  await b.router.drain();
  assert.equal(b.started.length, 0);
  assert.match(b.asked[0], /^\[查询结果 id=Q7 状态=中断 指令=「查 A」\]/);
  assert.deepEqual(b.sent, [{ text: '查询被打断了', replyTo: 'u1', quote: true }]);
  assert.deepEqual(b.state.data.lookups, {});

  const c = setup(['<reply>我查一下</reply><lookup>查</lookup>']);
  const turn = c.router.enqueue('c1', '[用户消息]\n查', { msgId: 'u1', owner: true });
  c.router.stopping = true;
  await turn;
  assert.equal(c.started.length, 0);
  assert.equal(c.state.data.lookups.Q1.prompt, '查');
});

// ---------- 真的 spawn（假 claude） ----------
function realWorkers(lookup = {}) {
  const state = { data: { tasks: {}, bindings: {}, seq: 0 }, save() {} };
  const done = [];
  const approvals = [];
  let wake = () => {};
  const w = new Workers({ worker: { workspaceRoot: root, defaultCwd: root, approvalTimeoutMin: 1, resultMaxChars: 6000, maxConcurrent: 6, lookup } }, state,
    () => { throw new Error('不该有任务结束事件'); }, (t, a) => approvals.push(a), () => {}, (l, r) => { done.push({ id: l.id, ...r }); wake(); });
  const next = (n = 1) => new Promise((resolve) => { const check = () => { if (done.length >= n) resolve(done); }; wake = check; check(); });
  return { w, state, done, approvals, next };
}
const lastArgs = () => JSON.parse(fs.readFileSync(argLog, 'utf8').trim().split('\n').pop());
const tools = (args, flag) => args[args.indexOf(flag) + 1].split(',');

function fakeMcp(t) {
  const servers = [
    { name: 'linear', status: 'connected', config: { type: 'http', url: 'https://example.invalid/mcp' },
      tools: [{ name: 'ListTeams', annotations: { readOnly: true } }, { name: 'CreateIssue' }] },
    { name: 'other', status: 'connected', config: { type: 'stdio', command: 'other', args: ['private-arg'] },
      tools: [{ name: 'inspect', annotations: { readOnly: true } }, { name: 'GetOrCreate', annotations: { readOnly: false } }] },
    { name: 'offline', status: 'failed', config: { command: 'offline' } },
  ];
  process.env.FAKE_MCP = JSON.stringify(servers);
  t.after(() => { delete process.env.FAKE_MCP; });
  return servers;
}

function assertReadOnly(args) {
  assert.deepEqual(tools(args, '--allowedTools').filter((t) => t.startsWith('mcp__')),
    ['mcp__linear__ListTeams', 'mcp__other__inspect']);
  assert.deepEqual(tools(args, '--disallowedTools'),
    ['mcp__linear__CreateIssue', 'mcp__offline__*', 'mcp__other__GetOrCreate']);
}

test('小兵：只读参数、在原目录跑、不建 worktree、不进任务记录，结束有结果', async () => {
  const { w, state, next } = realWorkers();
  const lk = w.startLookup({ id: 'Q1', chatId: 'c1', prompt: '查 foo', cwd: path.join(root, 'proj') });
  assert.equal(w.lookupsRunning('c1').length, 1);
  assert.equal(w.running().length, 0); // 不算任务
  const [r] = await next();
  assert.deepEqual(r, { id: 'Q1', status: 'done', result: '答案：查 foo' });
  assert.equal(lk.stepCount, 1);
  const { args, cwd, input } = lastArgs();
  assert.equal(fs.realpathSync(cwd), fs.realpathSync(path.join(root, 'proj')));
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep,WebSearch,WebFetch,Bash');
  assert.deepEqual(tools(args, '--disallowedTools'), ['mcp__*']);
  assert.ok(!tools(args, '--allowedTools').includes('Bash'));
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'default');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.ok(!args.includes('--permission-prompt-tool') && !args.includes('--mcp-config') && !args.includes('--settings'));
  assert.ok(!args.includes('acceptEdits') && !args.includes('--resume'));
  assert.match(input, /\[查询说明\] 这是一次只读查询/);
  assert.deepEqual(state.data.tasks, {});
  assert.equal(w.lookupsRunning().length, 0);
  assert.equal(w.procs.size, 0);
  assert.deepEqual(fs.readdirSync(root), ['proj']); // 没有 worktree 目录
});

test('普通 lookup 保留命令权限，MCP 与受限查询一样只预授权读取', async (t) => {
  fakeMcp(t);
  const { w, next } = realWorkers();
  w.startLookup({ id: 'Q2', chatId: 'c1', prompt: '查团队', cwd: root, open: true });
  await next();
  const { args, input } = lastArgs();
  assertReadOnly(args);
  assert.ok(tools(args, '--allowedTools').includes('Bash'));
  assert.ok(!args.includes('--strict-mcp-config') && !args.includes('--resume'));
  assert.match(input, /不能修改任何文件或外部系统的数据/);
});

test('受限 lookup 只补回有只读工具的已连接服务，配置不出现在命令行', async (t) => {
  const [linear, other] = fakeMcp(t);
  const { w, next } = realWorkers();
  w.startLookup({ id: 'Q3', chatId: 'c1', prompt: '查团队', cwd: root });
  await next();
  const { args, config } = lastArgs();
  assertReadOnly(args);
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.deepEqual(config, { mcpServers: { linear: linear.config, other: other.config } });
  assert.equal(args[args.indexOf('--mcp-config') + 1], '/dev/fd/3');
  assert.doesNotMatch(args.join(' '), /private-arg|example.invalid/);
});

test('受限 lookup 在 worktree 补回匹配来源的 env、headers，不串到其他目标', async (t) => {
  const { w, next } = realWorkers();
  const repo = fs.mkdtempSync(path.join(tmp, 'main-'));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, '-c', 'user.name=test', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'init');
  const wt = path.join(tmp, 'worktree');
  git(repo, 'worktree', 'add', '-q', '--detach', wt);
  const child = path.join(wt, 'sub');
  fs.mkdirSync(child);
  const configs = {
    local: { type: 'http', url: 'https://example.invalid/local' },
    user: { type: 'stdio', command: 'test', args: [] },
    project: { type: 'stdio', command: 'test', args: ['mcp'] },
    mismatch: { type: 'http', url: 'https://example.invalid/new' },
  };
  const file = path.join(tmp, '.claude.json');
  fs.writeFileSync(file, JSON.stringify({
    projects: { [repo]: { mcpServers: { local: { ...configs.local, headers: { Authorization: 'mock-header' } } } } },
    mcpServers: { user: { command: 'test', env: { TEST: 'mock-user' } },
      mismatch: { ...configs.mismatch, url: 'https://example.invalid/old', headers: { Authorization: 'wrong' } } },
  }));
  fs.writeFileSync(path.join(wt, '.mcp.json'), JSON.stringify({
    mcpServers: { project: { ...configs.project, env: { TEST: 'mock-project' } }, unapproved: { command: 'bad' } },
  }));
  process.env.FAKE_MCP = JSON.stringify(Object.entries(configs).map(([name, config]) => ({
    name, config, scope: name === 'mismatch' ? 'user' : name, status: 'connected',
    tools: [{ name: 'check', annotations: { readOnly: true } }],
  })));
  t.after(() => { delete process.env.FAKE_MCP; fs.unlinkSync(file); });
  w.startLookup({ id: 'Q4', chatId: 'c1', prompt: '查', cwd: child });
  await next();
  const { args, config: { mcpServers } } = lastArgs();
  assert.deepEqual(mcpServers, {
    local: { ...configs.local, headers: { Authorization: 'mock-header' } },
    user: { ...configs.user, env: { TEST: 'mock-user' } },
    project: { ...configs.project, env: { TEST: 'mock-project' } },
    mismatch: configs.mismatch,
  });
  assert.doesNotMatch(args.join(' '), /mock-|wrong|example.invalid/);
});

test('小兵：失败和超时都回事件', async () => {
  const { w, next } = realWorkers({ timeoutSec: 0.3 });
  w.startLookup({ id: 'Q1', chatId: 'c1', prompt: 'FAIL', cwd: root });
  w.startLookup({ id: 'Q2', chatId: 'c1', prompt: 'HANG', cwd: root });
  const done = await next(2);
  const byId = Object.fromEntries(done.map((d) => [d.id, d]));
  assert.equal(byId.Q1.status, 'failed');
  assert.match(byId.Q1.result, /boom/);
  assert.equal(byId.Q2.status, 'timeout');
  assert.match(byId.Q2.result, /查询超过 0.3 秒被中止/);
  assert.equal(w.procs.size, 0);
});

test('小兵：并发上限、cwd 限制；查询小兵请求确认一律拒绝，不经过 router；退出时被杀的不回事件', async () => {
  const { w, done, approvals } = realWorkers({ maxConcurrent: 2 });
  w.startLookup({ id: 'Q1', chatId: 'c1', prompt: 'HANG', cwd: root });
  w.startLookup({ id: 'Q2', chatId: 'c2', prompt: 'HANG', cwd: root });
  assert.throws(() => w.startLookup({ id: 'Q3', chatId: 'c1', prompt: 'HANG', cwd: root }), /同时运行的查询已达上限 2/);
  assert.throws(() => realWorkers().w.startLookup({ id: 'Q9', chatId: 'c1', prompt: 'x', cwd: '/no/such/dir' }), /工作目录不存在/);
  assert.deepEqual(w.lookupsRunning('c1').map((l) => l.id), ['Q1']);

  w.listen();
  await new Promise((r) => w.server.once('listening', r));
  const post = (body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: paths.socket, path: '/ask', method: 'POST' }, (res) => { let o = ''; res.on('data', (d) => { o += d; }); res.on('end', () => resolve(JSON.parse(o))); });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  // 查询小兵不是任务，不能请求确认：一律拒绝，也不会到 router
  const no = await post({ taskId: 'Q1', text: '想删掉 proj 目录，因为用不上了' });
  assert.equal(no.allow, false);
  assert.match(no.message, /只有运行中的任务才能请求确认/);
  assert.equal((await post({ taskId: 'Q1', text: '读 /etc/hosts' })).allow, false);
  assert.equal(approvals.length, 0);
  assert.equal(w.approvals.size, 0);

  const pids = [...w.procs.values()].map((c) => c.pid);
  const closed = Promise.all([...w.procs.values()].map((c) => new Promise((r) => c.once('close', r))));
  w.killAll();
  await closed;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(done.length, 0);
  assert.equal(pids.length, 2);
});

// ---------- 动手小兵（<run>） ----------
test('解析 <run>：cwd / resume / model 可选；正文里的标签字样不算', () => {
  const r = parseRouterOutput('<reply>我去处理</reply><run cwd="/workspace/a">清理 /tmp/x\n<reply>不是回复</reply></run><run resume="R3" model="sonnet">接着做</run><run> </run>');
  assert.equal(r.reply, '我去处理');
  assert.deepEqual(r.runs, [{ prompt: '清理 /tmp/x\n<reply>不是回复</reply>', cwd: '/workspace/a', resume: '' }, { prompt: '接着做', cwd: '', resume: 'R3', model: 'sonnet' }]);
  assert.deepEqual(r.lookups, []);
});

test('派 run：owner 说话的一轮才派，编号 R 开头，结果以「执行结果」回来；会话号留着能 resume', async () => {
  const { router, state, sent, asked, started, finish, workers } = setup(['<reply>我去处理</reply><run>清理临时目录</run>', '<reply>清完了</reply>', '<reply>接着弄</reply><run resume="R1">再删一个</run><run resume="R9">没有这次</run>', '<reply>没找到</reply>']);
  await router.enqueue('c1', '[用户消息]\n清一下', { msgId: 'u1', senderId: 'owner', owner: true });
  assert.deepEqual({ id: started[0].id, kind: started[0].kind, cwd: started[0].cwd }, { id: 'R1', kind: 'run', cwd: path.join(root, 'proj') });
  assert.equal(state.data.lookups.R1.kind, 'run');
  const lk = [...workers.lookupsRunning('c1')][0];
  await router.lookupDone({ ...lk, sessionId: 'sess-1', endedAt: lk.startedAt + 42_000 }, { status: 'done', result: '删了 3 个目录' });
  assert.match(asked[1], /^\[执行结果 id=R1 状态=done 用时=42s 指令=「清理临时目录」\]\n删了 3 个目录/);
  assert.deepEqual(sent[1], { text: '清完了', replyTo: 'u1', quote: true });
  assert.equal(state.data.runSessions.R1.sid, 'sess-1');
  // 接着做：带上那次的会话号和目录；找不到的那次回「未启动」事件
  await router.enqueue('c1', '[用户消息]\n再删一个', { msgId: 'u2', senderId: 'owner', owner: true });
  assert.deepEqual({ id: started[1].id, resume: started[1].resume, cwd: started[1].cwd }, { id: 'R2', resume: 'sess-1', cwd: path.join(root, 'proj') });
  assert.equal(started.length, 2);
  await router.drain();
  assert.match(asked[3], /^\[执行结果 id=R3 状态=未启动[\s\S]*找不到可以接着做的执行 R9/);
});

test('run 只认 owner / 副 owner 交代的事：提问人丢弃；owner 交代的事，查询结果回来的那一轮可以接着派 run 和 task', async () => {
  const a = setup(['<reply>好</reply><run>删库</run>']);
  await a.router.enqueue('c1', '[提问人 小王说]\n帮我删一下', { msgId: 'u1', senderId: 'g1', guest: true });
  assert.equal(a.started.length, 0);
  assert.deepEqual(a.sent.map((s) => s.text.split('\n')[0]), ['好', '没有启动：执行「删库」。原因：这件事不是主人或副 owner 交代的，需要主人或副 owner 说一声我才做。']);
  const b = setup(['<reply>查一下</reply><lookup>查</lookup>', '<reply>查到了，我去改配置</reply><run>改配置</run>']);
  await b.router.enqueue('c1', '[用户消息]\n看看为什么挂了，修好', { msgId: 'u1', senderId: 'owner', owner: true });
  await b.finish('Q1');
  assert.deepEqual(b.started.map((l) => [l.id, l.kind || 'lookup']), [['Q1', 'lookup'], ['R2', 'run']]);
  assert.deepEqual(b.sent.map((x) => x.text), ['查一下', '查到了，我去改配置']);
  // 提问人起头的查询，结果回来想动手：不派
  const c = setup(['<reply>查一下</reply><lookup>查</lookup>', '<reply>查到了</reply><run>改配置</run>']);
  await c.router.enqueue('c1', '[提问人 小王说]\n看看', { msgId: 'u1', senderId: 'g1', guest: true });
  await c.finish('Q1');
  assert.equal(c.started.length, 1);
  assert.match(c.sent.at(-1).text, /没有启动：执行「改配置」/);
});

test('重启：被打断的 run 不重做，告诉 router 可能只做了一半', async () => {
  const { router, state, asked, started } = setup(['<reply>知道了</reply>']);
  state.data.lookups.R5 = { id: 'R5', kind: 'run', chatId: 'c1', prompt: '装依赖', cwd: root, origin: { msgId: 'u1' }, at: 1 };
  await router.recover();
  await router.drain();
  assert.equal(started.length, 0);
  assert.match(asked[0], /^\[执行结果 id=R5 状态=中断[\s\S]*可能只做了一半/);
  assert.deepEqual(state.data.lookups, {});
});

test('动手小兵：整个放行的参数、能 resume、指定模型；并发和查询分开算', async (t) => {
  fakeMcp(t);
  const { w, next } = realWorkers({ maxConcurrent: 1 });
  w.startLookup({ id: 'Q1', chatId: 'c1', prompt: 'HANG', cwd: root });
  const lk = w.startLookup({ id: 'R1', chatId: 'c1', kind: 'run', prompt: '建个目录', cwd: path.join(root, 'proj'), resume: 'sess-9', model: 'sonnet' });
  assert.equal(lk.kind, 'run');
  const [r] = await next();
  assert.deepEqual(r, { id: 'R1', status: 'done', result: '答案：建个目录' });
  assert.equal(lk.sessionId, 's1');
  w.killAll(); // 那个还挂着的查询
  // 两个进程写日志的先后不定：按指令找到动手小兵的那一行
  const { args, input } = fs.readFileSync(argLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.input.startsWith('建个目录')).pop();
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.match(args[args.indexOf('--allowedTools') + 1], /^Bash,Read,Edit,Write/);
  assert.deepEqual(tools(args, '--allowedTools').filter((t) => t.startsWith('mcp__')), ['mcp__linear__*', 'mcp__other__*']);
  assert.equal(args[args.indexOf('--resume') + 1], 'sess-9');
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
  assert.ok(!args.includes('--tools') && !args.includes('--setting-sources'));
  assert.match(input, /\[执行说明\] 你是大总管派出的动手小兵/);
  assert.doesNotMatch(input, /只读查询/);
});

test('续接的任务上一次没留下会话：不算失败，开新会话带上交接内容接着做', async () => {
  const prev = { id: 'old', slug: 'old', chatId: 'c1', status: 'lost', engine: 'claude', mode: 'read', project: root, cwd: root, title: '删备份分支', ask: '删掉备份分支' };
  const state = { data: { tasks: { old: prev }, bindings: {}, seq: 0 }, save() {} };
  let ended = () => {};
  const w = new Workers({ worker: { workspaceRoot: root, defaultCwd: root, approvalTimeoutMin: 1, timeoutMin: 5, resultMaxChars: 6000, maxConcurrent: 6, maxPerProject: 6 } }, state, () => ended(), () => {}, () => {}, () => {});
  const t = w.start({ chatId: 'c1', prompt: '接着删完', resume: 'old', title: '续删' });
  assert.equal(t.freshReason, '上一次没有留下可续接的会话');
  await new Promise((r) => { ended = r; });
  const { args, input } = fs.readFileSync(argLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.input.includes('接着删完')).pop();
  assert.ok(!args.includes('--resume'));
  assert.match(input, /^\[接续说明\][\s\S]*\[原任务最初的指令\]\n删掉备份分支[\s\S]*\[这次的指令\]\n接着删完/);
});
