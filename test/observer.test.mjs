import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { progressInput, PROGRESS_PROMPT } from '../src/observer.mjs';
import { processHistory } from '../src/process-history.mjs';
import { rulesBlock } from '../src/memory.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-observe-'));
process.env.BOTPROXY_HOME = path.join(root, 'home');
const { DEFAULT_CONFIG, ensureHome } = await import('../src/config.mjs');
const { Router, routerPrompt } = await import('../src/router.mjs');
const { Workers } = await import('../src/workers.mjs');
ensureHome();

const bash = (id, command, extra) => ({ type: 'tool_use', name: 'Bash', id, input: { command, ...extra } });
const result = (id, content, is_error = false) => ({ type: 'tool_result', tool_use_id: id, content, is_error });

test('派发时的规则、长指令、已放行请求与跨检查的启动记录一路传到观察员和 router', { timeout: 5000 }, async (t) => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  Object.assign(cfg.worker, { workspaceRoot: root, defaultCwd: root, progressMin: [0.001] });
  const state = { data: { tasks: {}, bindings: {}, sessions: {}, rules: [
    { scope: 'global', id: 28, text: '按计划合入 staging 已获授权' },
    { scope: root, id: 29, text: '只操作测试库' },
    { scope: 'chat:c1', id: 30, text: '本群只谈本任务' },
    { scope: 'chat:c2', id: 31, text: '别群的要求' },
    { scope: '/other', id: 32, text: '其他项目的要求' },
  ] }, save() {} };
  const cfgRules = rulesBlock(state, root, 'c1');
  const sent = [];
  const checks = [];
  let child, checked, review;
  const workers = new Workers(cfg, state, () => {}, (task, a) => router.approvalRequested(task, a),
    (task, info) => router.progress(task, info).then(checked));
  workers.launch = (opts) => { child = opts; };
  const router = new Router(cfg, state, workers, async (chatId, text, opts) => { sent.push({ text, ...opts }); return 'm1'; });
  router.runSmall = async (sys, input) => {
    checks.push(input);
    return checks.length === 1 ? '<silent/>' : '<alert>疑似误杀其他进程</alert>';
  };
  router.ask = async (chatId, input) => {
    if (input.startsWith('[任务请求确认')) return '<allow req="r1"/>';
    review = input;
    return '<note>观察员提示误杀，已核对是任务自己启动的进程。</note>';
  };
  const prompt = '排查接口。' + '背景'.repeat(600) + '明确授权清理测试进程。' + '其他细节'.repeat(400) + '约束：不要修改生产库。';
  const task = workers.start({ chatId: 'c1', owner: 'owner', slug: 'api', title: '查接口', prompt, mode: 'read', engine: 'claude' });
  task.anchor = 'a1';
  t.after(() => {
    child.onData(JSON.stringify({ type: 'result', result: '已完成' }) + '\n');
    child.finish(0);
  });
  assert.ok(child.input.includes(cfgRules));
  assert.ok(!task.ask.includes('清理测试进程'));
  assert.equal((await workers.requestApproval(task, '推送这次的修复分支').promise).allow, true);
  const event = (type, block) => child.onData(JSON.stringify({ type, message: { content: [block] } }) + '\n');
  const waitCheck = () => new Promise((resolve) => { checked = resolve; });
  event('assistant', bash('b1', 'cd /tmp && PORT=8080 node server.js >out 2>&1 & echo $!'));
  event('user', result('b1', [{ type: 'text', text: '24680\n' }]));
  await waitCheck();
  // 运行中新增的规则仅 router 复核时可见，观察员看任务收到的那份。
  state.data.rules.push({ scope: root, id: 33, text: '刚加的规则' });
  event('assistant', bash('b2', 'kill 24680'));
  await waitCheck();
  const input = checks[1];
  assert.ok(input.includes(cfgRules));
  assert.doesNotMatch(input, /别群的要求|其他项目的要求|刚加的规则|预览规则|分工说明/);
  for (const s of [input, review]) {
    assert.match(s, /明确授权清理测试进程。.*不要修改生产库/);
    assert.match(s, /〔大总管放行〕推送这次的修复分支/);
    assert.match(s, /PID=24680 指定端口=8080 node server.js/);
    assert.match(s, /做：Bash kill 24680/);
    assert.match(s, /#29（本项目） 只操作测试库/);
  }
  assert.match(review, /刚加的规则/);
  assert.deepEqual(sent.at(-1), { text: '观察员提示误杀，已核对是任务自己启动的进程。', replyTo: 'a1', threadOnly: true });
  assert.ok(!sent.some((m) => m.mention));
});

test('不同任务的启动记录隔离，排除失败、查询、其他工具或无关输出，不把端口或任意数字当作 PID', () => {
  const h = processHistory();
  h.use(bash('q', 'lsof -i :4444', { run_in_background: true }));
  h.result(result('q', '55555'));
  h.use(bash('k', 'pkill -f server.js'));
  h.use({ ...bash('not-bash', 'node app.js &'), name: 'Read' });
  h.use(bash('failed', 'node failed.js & echo $!'));
  h.result(result('failed', '6677', true));
  assert.deepEqual(h.recent(), []);
  h.use(bash('py', 'python3 -m http.server 8081', { run_in_background: true }));
  h.use(bash('dev', 'npm run dev -- --port=5678 & echo $!'));
  h.result(result('other', '9999'));
  h.result(result('py', '7777'));
  h.result(result('dev', '无关输出 PID=9000'));
  assert.match(h.recent()[0], /指定端口=8081 python3/);
  assert.match(h.recent()[1], /指定端口=5678 npm run dev/);
  assert.doesNotMatch(h.recent().join(' '), /PID|无关输出|7777|9999/);
  assert.deepEqual(processHistory().recent(), []);
  for (let i = 0; i < 30; i++) h.use(bash('b' + i, 'node test-' + i + '.js &'));
  assert.equal(h.recent().length, 6);
  assert.match(h.recent().at(-1), /test-29/);
});

test('各段分别限长，保留授权规则、最新放行请求、最新动作和空闲时长', () => {
  const rules = [{ id: 1, scope: 'global', text: '按计划允许合入 staging' }];
  for (let i = 2; i <= 100; i++) rules.push({ id: i, scope: 'global', text: '普通规则'.repeat(100) });
  const long = '背景'.repeat(500);
  const items = Array(100).fill(long);
  const task = { title: long, ask: long, approved: ['旧请求', ...items, '最新放行'], progressSaid: items, startedAt: 0 };
  const info = { instruction: long.repeat(20) + '禁止发布', ownerRules: rulesBlock({ data: { rules } }), processes: items, entries: [...items, '做：最新动作'] };
  const input = progressInput(task, info);
  assert.ok(input.length < 12500, input.length);
  assert.match(input, /禁止发布[\s\S]*最新放行[\s\S]*允许合入 staging[\s\S]*做：最新动作/);
  assert.doesNotMatch(input, /旧请求/);
  assert.match(progressInput(task, { ...info, entries: [], idleMin: 19 }), /19 分钟没有动静/);
});

test('观察员区分正常操作与卡住，router 在两种概况配置下都要复核并区分 note 和 reply', () => {
  for (const re of [/停掉任务自己启动的进程/, /只读查询/, /owner 规则、任务指令/, /按计划合入 staging/, /长时间没有进展.*<alert>/]) assert.match(PROGRESS_PROMPT, re);
  for (const digestDirect of [true, false]) {
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.worker.digestDirect = digestDirect;
    const prompt = routerPrompt(cfg);
    assert.match(prompt, /<note>.*只记到该任务话题.*不 @ 主人/);
    assert.match(prompt, /误报：.*只输出 <note>/);
    assert.match(prompt, /卡住或长时间没有进展.*<reply>.*取消或调整/);
  }
});
