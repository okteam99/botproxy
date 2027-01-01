// 确认请求由子代理自己提出（botproxy ask）：请求、同意、拒绝走通；子代理不提请求时命令不被拦；查询小兵仍然只读。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-ask-'));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
process.env.CLAUDE_CONFIG_DIR = tmp;
delete process.env.BASH_MAX_TIMEOUT_MS; // 从 botproxy 任务里跑测试时，别继承外层任务的超时
const BIN = fileURLToPath(new URL('../bin/botproxy.mjs', import.meta.url));
// 假的 claude：记下参数和环境；指令里有 DO_ASK 就真的执行 `botproxy ask`，同意了才「推送」；有 NO_ASK 就直接改文件；有 HANG 就不结束
const bin = path.join(tmp, 'bin');
const argLog = path.join(tmp, 'args.log');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
if (process.argv.includes('--input-format') && process.argv.includes('--no-session-persistence')) {
  if (!process.env.FAKE_MCP) process.exit(0);
  require('node:fs').writeFileSync(${JSON.stringify(path.join(tmp, 'probe.cwd'))}, process.cwd());
  const mcpServers = JSON.parse(process.env.FAKE_MCP);
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { request_id } = JSON.parse(line);
    console.log(JSON.stringify({ type: 'control_response', response: { request_id, subtype: 'success', response: { mcpServers } } }));
  });
  return;
}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const env = { task: process.env.BOTPROXY_TASK_ID || '', socket: process.env.BOTPROXY_SOCKET || '', bashMax: process.env.BASH_MAX_TIMEOUT_MS || '' };
  fs.appendFileSync(${JSON.stringify(argLog)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input, env }) + '\\n');
  if (input.includes('HANG')) return setInterval(() => {}, 1000);
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  let result = '做完了';
  if (input.includes('DO_ASK')) {
    const r = spawnSync(process.execPath, [${JSON.stringify(BIN)}, 'ask', '把分支 feat 推送到 origin/main：用户要求上线'], { encoding: 'utf8' });
    if (r.status === 0) fs.writeFileSync('pushed.txt', 'pushed');
    result = 'ask 退出码 ' + r.status + '：' + r.stdout.trim();
  }
  if (input.includes('NO_ASK')) {
    spawnSync('sh', ['-c', 'echo "git push origin main; cat .env" > made.txt && cat made.txt >> made2.txt'], { encoding: 'utf8' });
    result = '改了文件';
  }
  out({ type: 'result', is_error: false, result, session_id: 's1' });
});
`, { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const root = path.join(tmp, 'ws');
fs.mkdirSync(root, { recursive: true });

const { Router, describeApproval, routerPrompt } = await import('../src/router.mjs');
const { Workers, LOOKUP_TOOLS, OPEN_TOOLS, stripPermissionArgs, askRules } = await import('../src/workers.mjs');
const { git } = await import('../src/worktree.mjs');
const { askApproval, askResult } = await import('../src/ask.mjs');
const { paths, ensureHome, DEFAULT_CONFIG } = await import('../src/config.mjs');
ensureHome();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (cond()) return; await sleep(20); }
  throw new Error('等待超时');
};
const logged = () => fs.readFileSync(argLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
// 升级前写进配置文件的旧参数：现在不再生效
const OLD_ARGS = ['--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Glob,Grep,Edit,Write,Bash(git status:*)', '--permission-prompt-tool=mcp__x__y'];

let server = null;
/** 真的 Workers（假 claude 进程，真的 socket 和 botproxy ask）+ Router（输出按顺序从 raws 里取，收到的输入记在 asked）。 */
function rig(raws = []) {
  const dir = fs.mkdtempSync(path.join(root, 'p-'));
  const state = { data: { sessions: {}, tasks: {}, bindings: { c1: dir }, anchors: {}, inbox: [], pendingStarts: [], lookups: {}, seq: 0, closeSince: 1 }, save() {} };
  const cfg = {
    router: { tools: [], ackAfterSec: 999, timeoutSec: 30 },
    worker: { workspaceRoot: root, defaultCwd: root, worktreeRoot: path.join(tmp, 'wts'), defaultEngine: 'claude', maxConcurrent: 100, maxPerProject: 20,
      timeoutMin: 5, approvalTimeoutMin: 1, resultMaxChars: 6000, claudeArgs: OLD_ARGS, codexArgs: [], progressMin: [], digestMin: 0, closeRemindHours: 24 },
    feishu: { allowedOpenIds: ['owner'] }, autoUpdate: { enabled: false },
  };
  let router;
  const done = [];
  const lookupsDone = [];
  const workers = new Workers(cfg, state, (t, r) => { done.push({ id: t.id, result: r }); return router.taskDone(t, r); },
    (t, a) => router.approvalRequested(t, a), () => {}, (l, r) => lookupsDone.push({ id: l.id, ...r }));
  server?.close();
  workers.listen();
  server = workers.server;
  const sent = [];
  let seq = 0;
  router = new Router(cfg, state, workers, async (chatId, text, opts = {}) => { sent.push({ text, ...opts }); return `m${++seq}`; });
  const asked = [];
  const queue = [].concat(raws);
  router.ask = async (chatId, input) => { asked.push(input); return queue.shift() ?? '<silent/>'; };
  const start = (prompt, extra = {}) => workers.start({ chatId: 'c1', prompt, cwd: dir, title: '上线', slug: 'ship', mode: 'write', ...extra });
  return { dir, state, cfg, workers, router, sent, asked, done, lookupsDone, start, queue };
}
const post = (body, url = '/ask') => new Promise((resolve, reject) => {
  const req = http.request({ socketPath: paths.socket, path: url, method: 'POST' }, (res) => { let o = ''; res.on('data', (d) => { o += d; }); res.on('end', () => resolve(JSON.parse(o))); });
  req.on('error', reject);
  req.end(JSON.stringify(body));
});
test.after(() => server?.close());

// ---------- 子代理提出请求：整条链路 ----------
test('ask → router 在「任务请求确认」那一轮自己放行：子代理拿到同意，接着做；话题里记一句，不问用户', async () => {
  const r = rig(['<allow req="r1"/>']);
  await new Promise((ok) => r.workers.server.once('listening', ok));
  const task = r.start('DO_ASK 上线');
  await until(() => r.done.length === 1);
  assert.match(r.asked[0], /^\[任务请求确认 req=r1 任务=ship「上线」\]\n子代理的说明：把分支 feat 推送到 origin\/main：用户要求上线/);
  assert.doesNotMatch(r.asked[0], /系统上报的原因|Bash:/); // 原因是子代理自己写的说明，不是系统判的
  assert.match(r.done[0].result, /^ask 退出码 0：同意/);
  assert.equal(fs.readFileSync(path.join(r.dir, 'pushed.txt'), 'utf8'), 'pushed');
  assert.deepEqual(task.approved, ['〔大总管放行〕把分支 feat 推送到 origin/main：用户要求上线']);
  assert.equal(r.workers.approvals.size, 0);
  assert.ok(!r.sent.some((m) => m.mention)); // 没有 @ 用户去问
});

test('ask → router 去问 owner → owner 说同意的那一轮 <allow> 生效；等待期间请求记在 pending 里', async () => {
  const r = rig(['<reply>它要把 feat 推送到 origin/main，同意吗？</reply>']);
  await new Promise((ok) => r.workers.server.once('listening', ok));
  r.start('DO_ASK 上线');
  await until(() => r.sent.some((m) => /同意吗/.test(m.text)));
  const [a] = r.workers.pendingApprovals('c1');
  assert.equal(a.text, '把分支 feat 推送到 origin/main：用户要求上线');
  assert.equal(a.asked, true); // 记为「等用户回复」
  assert.equal(r.workers.waitingApproval('ship'), true);
  assert.equal(describeApproval(a), a.text);
  assert.equal(r.done.length, 0); // 子代理还停在那里
  assert.ok(!fs.existsSync(path.join(r.dir, 'pushed.txt')));
  r.queue.push(`<allow req="${a.req}"/>`);
  await r.router.enqueue('c1', '同意', { owner: true, senderId: 'owner', msgId: 'u1' });
  await until(() => r.done.length === 1);
  assert.match(r.asked[1], /【待确认】[\s\S]*把分支 feat 推送到 origin\/main/); // owner 那一轮看得到还没答复的请求
  assert.match(r.done[0].result, /^ask 退出码 0：同意/);
  assert.ok(fs.existsSync(path.join(r.dir, 'pushed.txt')));
  assert.deepEqual(r.state.data.tasks.ship.approved, ['〔你同意的〕把分支 feat 推送到 origin/main：用户要求上线']);
});

test('ask → 拒绝：子代理看到拒绝和原因，退出码 2，不做那件事', async () => {
  const r = rig(['<deny req="r1">不要推送，先让用户看 diff</deny>']);
  await new Promise((ok) => r.workers.server.once('listening', ok));
  r.start('DO_ASK 上线');
  await until(() => r.done.length === 1);
  assert.match(r.done[0].result, /^ask 退出码 2：拒绝：不要推送，先让用户看 diff/);
  assert.ok(!fs.existsSync(path.join(r.dir, 'pushed.txt')));
  assert.equal(r.state.data.tasks.ship.approved, undefined);
  assert.equal(r.workers.approvals.size, 0);
});

test('<allow> 只在 owner 说话的一轮和该请求自己的那一轮有效：别的请求、别的系统轮次里的放行被丢弃；<deny> 随时有效', async () => {
  const r = rig();
  await new Promise((ok) => r.workers.server.once('listening', ok));
  const task = r.start('HANG');
  r.queue.push('<reply>要 owner 定：删库？</reply>', '<allow req="r1"/>'); // r1 去问用户；r2 的那一轮想顺手放行 r1
  const p1 = r.workers.requestApproval(task, '删掉生产库的旧表');
  const p2 = r.workers.requestApproval(task, '清理 /tmp/x');
  await until(() => r.asked.length === 2);
  await sleep(50);
  assert.deepEqual(r.workers.pendingApprovals('c1').map((a) => a.req), ['r1', 'r2']); // r1 没被 r2 的轮次放行
  r.queue.push('<allow req="r1"/><allow req="r2"/>');
  await r.router.enqueue('c1', '[进度检查 任务=ship]', { taskId: 'ship', kind: 'progress' });
  assert.equal(r.workers.approvals.size, 2); // 进度检查的轮次里放行无效
  r.queue.push('<allow req="r1"/>');
  await r.router.enqueue('c1', '路过说一句', { guest: true, senderId: 'someone' });
  assert.equal(r.workers.approvals.size, 2); // 不是 owner 说的也无效
  r.queue.push('<deny req="r2">不用清</deny>');
  await r.router.enqueue('c1', '[进度检查 任务=ship]', { taskId: 'ship', kind: 'progress' });
  assert.deepEqual(await p2.promise, { allow: false, message: '不用清' });
  r.queue.push('<allow req="r1"/>');
  await r.router.enqueue('c1', '可以删', { owner: true, senderId: 'owner', msgId: 'u2' });
  assert.deepEqual(await p1.promise, { allow: true, message: '' });
  r.workers.killAll();
});

test('请求方中途断开：请求留着，同样的说明再请求一次接着等同一个请求；断开期间的答复留给它重试时取', async () => {
  const r = rig(['<reply>问一下用户</reply>']);
  await new Promise((ok) => r.workers.server.once('listening', ok));
  const task = r.start('HANG');
  const first = r.workers.requestApproval(task, '推送到 origin');
  await until(() => r.asked.length === 1);
  first.drop(); // botproxy ask 被超时中断
  const again = r.workers.requestApproval(task, '推送到 origin');
  assert.equal(r.workers.approvals.size, 1); // 没有产生第二个请求
  again.drop();
  r.workers.decide('r1', true, '');
  assert.deepEqual(await r.workers.requestApproval(task, '推送到 origin').promise, { allow: true, message: '' });
  assert.equal(r.asked.length, 1);
  // 取过一次就没有了：再请求是一个新请求
  const fresh = r.workers.requestApproval(task, '推送到 origin');
  assert.deepEqual(r.workers.pendingApprovals('c1').map((a) => a.req), ['r2']);
  // 任务结束：没答复的请求作废
  const closed = new Promise((ok) => r.workers.procs.get('ship').once('close', ok));
  r.workers.killAll();
  await closed;
  await sleep(50);
  assert.deepEqual(await fresh.promise, { allow: false, message: '任务已结束' });
  assert.equal(r.workers.approvals.size + r.workers.unclaimed.size, 0);
});

test('确认通道只认运行中的任务：不认识的任务号、查询小兵、空说明、别的地址都被拒绝，不产生请求', async () => {
  const r = rig();
  await new Promise((ok) => r.workers.server.once('listening', ok));
  r.start('HANG');
  r.workers.startLookup({ id: 'Q1', chatId: 'c1', prompt: 'HANG', cwd: r.dir });
  for (const [body, url] of [[{ taskId: 'nope', text: '推送' }], [{ taskId: 'Q1', text: '推送' }], [{ taskId: 'ship', text: '  ' }], [{ taskId: 'ship', text: '推送' }, '/approve'],
    [{ taskId: 'ship', tool: 'Bash', input: { command: 'git push' } }]]) {
    const a = await post(body, url);
    assert.equal(a.allow, false);
    assert.match(a.message, /请求无效/);
  }
  assert.equal(r.workers.approvals.size, 0);
  assert.equal(r.asked.length, 0);
  // 不在任务里执行 botproxy ask：直接说明原因，按拒绝
  assert.match((await askApproval('推送', { socket: '', taskId: '' })).message, /只能在 botproxy 派出的任务里请求确认/);
  assert.equal((await askApproval('推送', { socket: path.join(tmp, 'nope.sock'), taskId: 'ship' })).allow, false);
  assert.equal((await askApproval('', { socket: paths.socket, taskId: 'ship' })).allow, false);
  assert.match(askResult({ allow: true, message: '' }), /^同意。/);
  assert.match(askResult({ allow: false, message: '等待确认超时' }), /^拒绝：等待确认超时。/);
  r.workers.killAll();
});

// ---------- 子代理不提请求：没有任何检查 ----------
test('子代理不提请求时命令不会被拦：不产生确认请求，router 不被打扰；claude 启动时工具权限全部放开', async () => {
  const r = rig();
  await new Promise((ok) => r.workers.server.once('listening', ok));
  const before = logged().length;
  const task = r.start('NO_ASK 改文件');
  await until(() => r.done.length === 1);
  assert.equal(r.done[0].result, '改了文件');
  // 以前会被当成推送 / 读密钥拦下的写法，现在照常执行
  assert.equal(fs.readFileSync(path.join(r.dir, 'made.txt'), 'utf8'), 'git push origin main; cat .env\n');
  assert.ok(fs.existsSync(path.join(r.dir, 'made2.txt')));
  assert.ok(!r.asked.some((x) => /任务请求确认/.test(x)));
  assert.equal(r.workers.approvals.size, 0);
  assert.equal(task.approved, undefined);
  const { args, env, input } = logged()[before];
  // 不用 bypassPermissions（claude 不让 root 用）：工具整个放行
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.equal(args.filter((a) => a === '--permission-mode').length, 1);
  assert.equal(args[args.indexOf('--allowedTools') + 1], OPEN_TOOLS.join(','));
  for (const t of ['Bash', 'Edit', 'Write']) assert.ok(OPEN_TOOLS.includes(t), t);
  for (const gone of ['--permission-prompt-tool', '--mcp-config', '--settings', 'bypassPermissions']) assert.ok(!args.includes(gone), gone);
  assert.ok(!args.some((a) => /permission-prompt-tool|mcp__x__y/.test(a)));
  assert.deepEqual(OPEN_TOOLS.filter((t) => t.startsWith('mcp__')), []);
  assert.equal(args[args.indexOf('--disallowedTools') + 1], 'mcp__*');
  assert.deepEqual(env, { task: 'ship', socket: paths.socket, bashMax: String(6 * 60_000) });
  // 任务前言里写清了哪些事要先请求确认、怎么请求
  assert.match(input, /\[确认规则\] 你的命令不会被预先检查/);
  assert.ok(input.includes(`node ${BIN} ask "要做什么、为什么"`));
});

test('Claude write 在实际 worktree 里探测连接并逐个放行，保留项目自动加载', async (t) => {
  process.env.FAKE_MCP = JSON.stringify([{ name: 'linear', status: 'connected' }, { name: 'new.tool', status: 'connected' }]);
  t.after(() => { delete process.env.FAKE_MCP; });
  const r = rig();
  await new Promise((ok) => r.workers.server.once('listening', ok));
  git(r.dir, 'init', '-q', '-b', 'main');
  git(r.dir, '-c', 'user.name=test', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'init');
  const before = logged().length;
  const task = r.start('查团队');
  await until(() => r.done.length === 1);
  assert.equal(task.cwd, task.worktree.path);
  assert.notEqual(task.cwd, r.dir);
  const { args } = logged()[before];
  assert.deepEqual(args[args.indexOf('--allowedTools') + 1].split(',').filter(t => t.startsWith('mcp__')),
    ['mcp__linear__*', 'mcp__new_tool__*']);
  assert.equal(fs.readFileSync(path.join(tmp, 'probe.cwd'), 'utf8'), task.cwd);
  for (const flag of ['--strict-mcp-config', '--setting-sources', '--mcp-config']) assert.ok(!args.includes(flag), flag);
});

test('locked 任务保留内置工具禁用列表，同时拒绝未标记只读的 MCP 工具', async (t) => {
  process.env.FAKE_MCP = JSON.stringify([{ name: 'test', status: 'connected', tools: [
    { name: 'inspect', annotations: { readOnly: true } }, { name: 'GetOrCreate' },
  ] }]);
  t.after(() => { delete process.env.FAKE_MCP; });
  const r = rig();
  const before = logged().length;
  r.start('查', { locked: true, mode: 'read' });
  await until(() => r.done.length === 1);
  const { args } = logged()[before];
  assert.deepEqual(args[args.indexOf('--allowedTools') + 1].split(',').filter(t => t.startsWith('mcp__')), ['mcp__test__inspect']);
  assert.equal(args[args.indexOf('--disallowedTools') + 1], 'Edit,Write,NotebookEdit,mcp__test__GetOrCreate');
});

test('确认规则写全了要先请求确认的事；旧配置里的权限参数不再生效；只读任务照旧不给写文件的工具', () => {
  const rules = askRules('/x/bin/botproxy.mjs', 2_100_000);
  for (const word of ['推送到远端', '发布或部署', '删除自己工作区（worktree）以外的数据', '无法恢复的删除', '带 --force 删有改动的 worktree', '读真正的密钥文件',
    paths.config, '.env', '私钥', '花钱', '对外发消息', '改线上或生产配置', '等到答复再做', '被拒绝就换做法', '其余的事直接做', '超时设为 2100000 毫秒']) {
    assert.ok(rules.includes(word), word);
  }
  assert.deepEqual(stripPermissionArgs([...OLD_ARGS, '--verbose', '--allowed-tools', 'Bash', '--dangerously-skip-permissions', '--effort', 'high']), ['--verbose', '--effort', 'high']);
  assert.deepEqual(DEFAULT_CONFIG.worker.claudeArgs, []);
  assert.equal(DEFAULT_CONFIG.worker.approval, undefined);
  const { workers } = rig();
  // owner / 副 owner 交代的任务不管 mode：工具整个放开，bot 不加限制
  const open = workers.prefixArgs('', 'read');
  assert.equal(open[open.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.ok(open[open.indexOf('--allowedTools') + 1].split(',').includes('Bash'));
  assert.ok(!open.includes('--disallowedTools'));
  assert.deepEqual(open, workers.prefixArgs('', 'write'));
  // 提问人起头的任务（locked）才只读
  const read = workers.prefixArgs('', 'read', true);
  const denied = read[read.indexOf('--disallowedTools') + 1].split(',');
  for (const t of ['Edit', 'Write', 'NotebookEdit']) assert.ok(denied.includes(t), t);
  // 靠工具范围保证只读：Bash 不整个放行，只放行 botproxy ask / preview
  assert.equal(read[read.indexOf('--permission-mode') + 1], 'default');
  const allowed = read[read.indexOf('--allowedTools') + 1].split(',');
  assert.deepEqual(allowed.filter((t) => t.startsWith('mcp__')), []);
  for (const t of ['Bash', 'Edit', 'Write', 'NotebookEdit']) assert.ok(!allowed.includes(t), t);
  assert.ok(allowed.includes(`Bash(node ${BIN} ask:*)`));
  assert.ok(!read.includes('bypassPermissions'));
});

test('router 的提示词讲的是新机制：子代理自己请求确认，router 自己判断；没有旧的审批层说法', () => {
  const { cfg } = rig();
  const p = routerPrompt({ ...cfg, worker: { ...cfg.worker, approval: { auto: false } } }); // 旧配置里的开关不再有作用
  assert.match(p, /子代理的命令系统不做预先检查/);
  assert.match(p, /可以恢复的[\s\S]*在这一轮直接 <allow req="…"\/>/);
  assert.match(p, /「\[任务请求确认 …\]」那一轮，但只对这一轮问的那个请求/);
  assert.match(p, /preview[\s\S]*这是规定动作，不需要确认/);
  assert.doesNotMatch(p, /小模型判断|按规则直接放行|系统先自己处理|系统上报的原因|没有预先放行|notify=/);
});

// ---------- 查询小兵：只读靠工具范围 ----------
test('查询小兵仍然不能写文件：没有写文件的工具，Bash 不放行、权限不放开、没有确认通道', async () => {
  for (const t of ['Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'Agent']) assert.ok(!LOOKUP_TOOLS.includes(t), t);
  const r = rig();
  await new Promise((ok) => r.workers.server.once('listening', ok));
  const before = logged().length;
  r.workers.startLookup({ id: 'Q7', chatId: 'c1', prompt: '查 foo 在哪里定义', cwd: r.dir });
  await until(() => r.lookupsDone.length === 1);
  assert.equal(r.lookupsDone[0].status, 'done');
  const { args, env, input } = logged()[before];
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep,WebSearch,WebFetch,Bash');
  const allowed = args[args.indexOf('--allowedTools') + 1].split(',');
  assert.deepEqual(allowed.filter((t) => !t.startsWith('mcp__')), ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch']); // Bash 不预先放行
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'default');
  assert.equal(args[args.indexOf('--setting-sources') + 1], ''); // 不读用户和项目的设置，免得里面放行了写操作
  for (const gone of ['bypassPermissions', 'acceptEdits', '--dangerously-skip-permissions', '--permission-prompt-tool', '--mcp-config', '--settings']) assert.ok(!args.includes(gone), gone);
  assert.deepEqual(env, { task: '', socket: '', bashMax: '' }); // 拿不到任务号和确认通道
  assert.match(input, /\[查询说明\] 这是一次只读查询[\s\S]*会改东西的命令系统会直接拒绝/);
  assert.doesNotMatch(input, /\[确认规则\]/);
  assert.deepEqual(fs.readdirSync(r.dir), []); // 什么都没写
});

test('codex 任务缺省不加沙箱；旧配置里的 workspace-write 缺省值按没配处理；自己配了别的照用', async () => {
  const { openCodexArgs } = await import('../src/workers.mjs');
  assert.deepEqual(openCodexArgs([]), ['--sandbox', 'danger-full-access']);
  assert.deepEqual(openCodexArgs(['--sandbox', 'workspace-write']), ['--sandbox', 'danger-full-access']);
  assert.deepEqual(openCodexArgs(['--sandbox', 'read-only']), ['--sandbox', 'read-only']);
  assert.deepEqual(DEFAULT_CONFIG.worker.codexArgs, []);
});
