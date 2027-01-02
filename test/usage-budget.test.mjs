// 省 token：任务按用途选模型（--model 只出现一次）、续接沿用模型、续接前检查旧会话（太大 / 空闲太久就换新会话并带上上次结果）、附加给任务的省 token 说明。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-budget-')));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' });
// 假的 claude：把参数和输入记下来；输出主会话两次调用（第二次的上下文由指令里的 CTX=数字 决定）、一次子代理调用（带 parent_tool_use_id，不该算进去）和 result。
// 假的 codex：只记参数，什么也不做。
const bin = path.join(tmp, 'bin');
const argLog = path.join(tmp, 'args.log');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
if (process.argv.includes('--input-format') && process.argv.includes('--no-session-persistence')) process.exit(0); // MCP 探测
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('  --model <model>'); process.exit(0); }
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(argLog)}, JSON.stringify({ args, input }) + '\\n');
  if (input.includes('DO_COMMIT')) {
    const { execFileSync } = require('node:child_process');
    fs.writeFileSync('made-' + Date.now() + '.txt', 'x');
    execFileSync('git', ['add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['commit', '-qm', 'work'], { stdio: 'ignore' });
  }
  const ctx = Number(([...input.matchAll(/CTX=(\\d+)/g)].pop() || [])[1] || 50000); // 取最后一个：换新会话时前面带着上次指令里的
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  const usage = (i, cr, cc) => ({ input_tokens: i, cache_read_input_tokens: cr, cache_creation_input_tokens: cc, output_tokens: 3 });
  out({ type: 'assistant', parent_tool_use_id: null, message: { usage: usage(2, 1000, 500), content: [{ type: 'tool_use', name: 'Agent', input: { description: 'x' } }] } });
  out({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { usage: usage(2, 900000, 0), content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.txt' } }] } });
  out({ type: 'assistant', parent_tool_use_id: null, message: { usage: usage(4, ctx - 1004, 1000), content: [{ type: 'text', text: '好了' }] } });
  out({ type: 'result', is_error: false, result: '结果：' + input.split('\\n')[0], session_id: 's-' + Math.random().toString(36).slice(2), usage: usage(99, 9999999, 99) });
});
`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(argLog)}, JSON.stringify({ codex: true, args: process.argv.slice(2) }) + '\\n');
process.stdin.resume(); process.stdin.on('end', () => process.exit(0));
`, { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const root = path.join(tmp, 'ws');
const wtRoot = path.join(tmp, 'wts');
fs.mkdirSync(root, { recursive: true });

const { parseRouterOutput, cleanModel } = await import('../src/parse.mjs');
const { Workers, stripModelArg, chooseModel, SPLIT_TIPS } = await import('../src/workers.mjs');
const { Router } = await import('../src/router.mjs');
const { git } = await import('../src/worktree.mjs');
const { buildDigest } = await import('../src/digest.mjs');
const { paths, ensureHome, DEFAULT_CONFIG } = await import('../src/config.mjs');
ensureHome();

let repoSeq = 0;
function makeRepo() {
  const repo = path.join(root, `proj${++repoSeq}`);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), '1');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return repo;
}
const until = async (cond, what = '条件', ms = 15_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`等待超时：${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};
const calls = () => (fs.existsSync(argLog) ? fs.readFileSync(argLog, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);
const modelsIn = (args) => args.flatMap((a, i) => (a === '--model' ? [args[i + 1]] : a.startsWith('--model=') ? [a.slice(8)] : []));

/** 真的 Workers（假 claude）。worker 配置可覆盖；返回 run(spec) = 启动并等它结束，拿到任务记录和那次调用。 */
function rig(worker = {}) {
  const repo = makeRepo();
  const state = { data: { sessions: {}, tasks: {}, bindings: { c1: repo }, anchors: {}, inbox: [], pendingStarts: [], lookups: {}, seq: 0 }, save() {} };
  const c = {
    workspaceRoot: root, defaultCwd: root, worktreeRoot: wtRoot, defaultEngine: 'claude', maxConcurrent: 6, maxPerProject: 3,
    timeoutMin: 5, approvalTimeoutMin: 1, resultMaxChars: 6000, claudeArgs: ['--model', 'opus', '--permission-mode', 'acceptEdits'], codexArgs: [], progressMin: [],
    ...worker,
  };
  const done = [];
  const workers = new Workers({ worker: c }, state, (t, r) => done.push({ t, r }), () => {}, () => {}, () => {});
  const run = async (spec) => {
    const before = calls().length;
    const task = workers.start({ chatId: 'c1', cwd: repo, title: '标题', mode: 'write', prompt: '做事', ...spec });
    await until(() => task.status !== 'running', `任务 ${task.id} 结束`);
    const mine = calls().slice(before);
    return { task, call: mine[mine.length - 1] };
  };
  return { repo, state, workers, run, done, cfg: c };
}

// ---------- 解析 ----------
test('<task model>：合法的别名或模型 id 收下（纯字母别名转小写），不合法的忽略', () => {
  const one = (attr) => parseRouterOutput(`<task slug="a" mode="write" ${attr}>做</task>`).tasks[0].model;
  assert.equal(one('model="fable"'), 'fable');
  assert.equal(one('model="Opus"'), 'opus');
  assert.equal(one('model="claude-opus-5-5"'), 'claude-opus-5-5');
  assert.equal(one('model="sonnet[1m]"'), 'sonnet[1m]');
  assert.equal(one('model="us.anthropic.claude-sonnet-5-5-v1:0"'), 'us.anthropic.claude-sonnet-5-5-v1:0');
  for (const bad of ['model=""', 'model="--dangerously-skip-permissions"', 'model="opus haiku"', 'model="a;rm -rf"', `model="${'x'.repeat(101)}"`]) {
    assert.equal(one(bad), undefined, bad);
  }
  assert.equal('model' in parseRouterOutput('<task slug="a" mode="read">做</task>').tasks[0], false);
  assert.equal(cleanModel(' haiku '), 'haiku');
});

// ---------- 选模型 ----------
test('stripModelArg：两种写法的 --model 都拿掉，记下最后一个值', () => {
  assert.deepEqual(stripModelArg(['--model', 'opus', '--x', 'y']), { args: ['--x', 'y'], model: 'opus' });
  assert.deepEqual(stripModelArg(['--a', '--model=sonnet', '--model', 'opus']), { args: ['--a'], model: 'opus' });
  assert.deepEqual(stripModelArg(['--a']), { args: ['--a'], model: '' });
  assert.deepEqual(stripModelArg(), { args: [], model: '' });
});

test('chooseModel：<task model> > 续接沿用 > 按 mode 的缺省 > claudeArgs 的 --model > claude 默认', () => {
  const models = { read: 'sonnet', write: 'opus' };
  assert.equal(chooseModel({ model: 'fable', mode: 'read', models, argModel: 'opus' }), 'fable');
  assert.equal(chooseModel({ mode: 'read', models, argModel: 'opus' }), 'sonnet');
  assert.equal(chooseModel({ mode: 'write', models, argModel: 'haiku' }), 'opus');
  assert.equal(chooseModel({ mode: 'read', models: { read: '' }, argModel: 'opus' }), 'opus');
  assert.equal(chooseModel({ mode: 'read', models: { read: '' } }), '');
  // 续接：记着上次的模型就沿用（哪怕是 '' = claude 默认）；写了 model 按写的来
  assert.equal(chooseModel({ mode: 'read', prev: { model: 'fable' }, models, argModel: 'opus' }), 'fable');
  assert.equal(chooseModel({ mode: 'read', prev: { model: '' }, models, argModel: 'opus' }), '');
  assert.equal(chooseModel({ model: 'haiku', mode: 'read', prev: { model: 'fable' }, models }), 'haiku');
  // 改版前没记模型的任务：接旧会话时用它当时的（claudeArgs 里的）；换新会话就按新任务选
  assert.equal(chooseModel({ mode: 'read', prev: {}, models, argModel: 'opus' }), 'opus');
  assert.equal(chooseModel({ mode: 'read', prev: {}, fresh: true, models, argModel: 'opus' }), 'sonnet');
});

test('缺省配置：read 用 sonnet、write 用 opus，续接检查 100k token / 60 分钟 / 前缀变了 30k，带省 token 说明', () => {
  assert.deepEqual(DEFAULT_CONFIG.worker.models, { read: 'sonnet', write: 'opus' });
  assert.deepEqual(DEFAULT_CONFIG.worker.resumeCheck, { maxContextTokens: 100000, maxIdleMin: 60, carryMaxChars: 6000, promptChangeMinContext: 30000 });
  assert.equal(DEFAULT_CONFIG.worker.tokenTips, true);
});

test('传给 claude 的 --model 只出现一次，按优先级决定；记在任务上；codex 不受影响', async () => {
  const r = rig();
  const read = await r.run({ mode: 'read' });
  assert.deepEqual(modelsIn(read.call.args), ['sonnet']); // claudeArgs 里的 --model opus 被换掉，不重复
  assert.equal(read.task.model, 'sonnet');
  assert.ok(read.call.args.includes('--permission-mode'), 'claudeArgs 其余参数照旧');
  const write = await r.run({});
  assert.deepEqual(modelsIn(write.call.args), ['opus']);
  assert.equal(write.task.model, 'opus');
  const named = await r.run({ mode: 'read', model: 'fable' });
  assert.deepEqual(modelsIn(named.call.args), ['fable']);
  assert.equal(named.task.model, 'fable');

  // 关掉按 mode 的缺省：退回 claudeArgs 里的 --model；claudeArgs 也没有就不传，用 claude 默认
  const off = rig({ models: { read: '', write: '' } });
  assert.deepEqual(modelsIn((await off.run({ mode: 'read' })).call.args), ['opus']);
  const bare = rig({ models: { read: '', write: '' }, claudeArgs: ['--model=haiku', '--permission-mode', 'acceptEdits'] });
  assert.deepEqual(modelsIn((await bare.run({ mode: 'read' })).call.args), ['haiku']);
  const none = rig({ models: { read: '', write: '' }, claudeArgs: [] });
  const n = await none.run({ mode: 'read' });
  assert.deepEqual(modelsIn(n.call.args), []);
  assert.equal(n.task.model, '');

  const before = calls().length;
  const cx = r.workers.start({ chatId: 'c1', cwd: r.repo, title: 'codex', mode: 'read', prompt: '查', engine: 'codex', model: 'fable' });
  assert.equal(cx.model, undefined);
  await until(() => cx.status !== 'running', 'codex 任务结束');
  const cc = calls().slice(before).find((x) => x.codex);
  assert.ok(cc && !cc.args.includes('--model'), 'codex 的参数里没有 --model');
});

test('任务结束时记下主会话最后一次调用的上下文（不算子代理、不用 result 里的累计数）', async () => {
  const r = rig();
  const { task } = await r.run({ mode: 'read', prompt: '查 CTX=123456' });
  assert.equal(task.contextTokens, 123456);
});

// ---------- 续接 ----------
test('续接：没写 model 沿用上次的模型并 --resume 接上旧会话；写了 model 按写的来', async () => {
  const r = rig();
  const first = await r.run({ mode: 'read', model: 'fable', prompt: '查一下 CTX=20000' });
  const again = await r.run({ resume: first.task.id, prompt: '再看看' });
  assert.deepEqual(modelsIn(again.call.args), ['fable']);
  assert.ok(again.call.args.includes('--resume'));
  assert.equal(again.call.args[again.call.args.indexOf('--resume') + 1], first.task.sessionId);
  assert.equal(again.task.model, 'fable');
  assert.equal(again.task.freshReason, undefined);
  const third = await r.run({ resume: again.task.id, model: 'sonnet', prompt: '换个模型' });
  assert.deepEqual(modelsIn(third.call.args), ['sonnet']);

  // 改版前的任务（没记模型、没记上下文）：接旧会话时用 claudeArgs 里的模型，不按 mode 缺省换掉
  r.state.data.tasks.legacy = { id: 'legacy', slug: 'legacy', chatId: 'c1', title: '旧', engine: 'claude', mode: 'read', project: r.repo, projectKey: r.repo, cwd: r.repo, status: 'done', sessionId: 'old-sid', startedAt: Date.now() - 60_000, endedAt: Date.now() - 30_000, closedAt: Date.now() };
  const legacy = await r.run({ resume: 'legacy', prompt: '接着' });
  assert.deepEqual(modelsIn(legacy.call.args), ['opus']);
  assert.equal(legacy.call.args[legacy.call.args.indexOf('--resume') + 1], 'old-sid');
});

test('续接：旧会话上下文超过阈值时开新会话，指令前面带上原任务、上次结果、分支和 worktree；worktree 与分支沿用', async () => {
  const r = rig();
  const first = await r.run({ slug: 'big-job', title: '大活', prompt: '最初的指令：把登录改好 CTX=150000 DO_COMMIT' });
  assert.equal(first.task.contextTokens, 150000);
  const wt = first.task.worktree;
  fs.writeFileSync(path.join(paths.tasks, 'big-job.result.txt'), '上次的汇报：改了 login.js'); // 结果文件按任务号存
  const again = await r.run({ resume: 'big-job', prompt: '把它合并推送 CTX=50000' });
  const { args, input } = again.call;
  assert.ok(!args.includes('--resume'), '不接旧会话');
  assert.match(again.task.freshReason, /旧会话过大（约 150k token，上限 100k）/);
  assert.match(input, /^\[接续说明\] 这是接着任务 big-job「大活」上一次的工作/);
  assert.match(input, /之前的对话细节不在你的上下文里，需要时自己看 git log \/ git diff/);
  assert.match(input, /\[原任务最初的指令\]\n最初的指令：把登录改好/);
  assert.match(input, /\[上一次运行的结果汇报（完成）\]\n上次的汇报：改了 login\.js/);
  assert.ok(input.includes(`分支 ${wt.branch}，worktree ${wt.path}`));
  assert.match(input, /\[这次的指令\]\n把它合并推送/);
  assert.ok(input.includes(`[工作区说明] 你在一个独立的 git worktree 里工作：${wt.path}`), '新会话要重新交代工作区规矩');
  assert.ok(!input.includes('[排查要求]'), '改代码的任务不带排查要求');
  assert.ok(!input.includes('[上一次途中报过的进展'), '没报过进展就不写这一段');
  assert.equal(again.task.id, 'big-job-2');
  assert.deepEqual(again.task.worktree, wt);
  assert.deepEqual(modelsIn(args), ['opus'], '沿用上次的模型');
  assert.equal(again.task.contextTokens, 50000, '新会话量到的是自己的上下文');

  // 再续接一次（新会话已经不大）：照旧 --resume；指令记录的是 router 给的原文，不含交接内容
  const third = await r.run({ resume: 'big-job-2', prompt: '再改一点' });
  assert.ok(third.call.args.includes('--resume'));
  assert.equal(fs.readFileSync(path.join(paths.tasks, 'big-job-2.prompt.txt'), 'utf8'), '把它合并推送 CTX=50000');
});

test('续接：离上次结束超过空闲阈值时开新会话；链上不是第一次时也带上上一次的指令；结果过长截断', async () => {
  const r = rig({ resumeCheck: { maxContextTokens: 100000, maxIdleMin: 60, carryMaxChars: 50 } });
  const first = await r.run({ slug: 'idle-job', title: '闲置', mode: 'read', prompt: '第一次 CTX=1000' });
  const second = await r.run({ resume: 'idle-job', prompt: '第二次' });
  assert.ok(second.call.args.includes('--resume'));
  second.task.endedAt = Date.now() - 61 * 60_000;
  fs.writeFileSync(path.join(paths.tasks, `${second.task.id}.result.txt`), '长'.repeat(80));
  second.task.progressSaid = ['进展：日志里有 X_FAILED 的报错'];
  const third = await r.run({ resume: second.task.id, prompt: '第三次' });
  const { args, input } = third.call;
  assert.ok(!args.includes('--resume'));
  assert.match(third.task.freshReason, /旧会话空闲过久（61 分钟，上限 60 分钟）/);
  assert.match(input, /\[原任务最初的指令\]\n第一次/);
  assert.match(input, /\[上一次（idle-job-2）的指令\]\n第二次/);
  assert.match(input, /长{50}\n…（已截断，共 80 字）/);
  assert.match(input, /\[工作目录\] /);
  assert.ok(input.includes('[工作区说明] 这是查看 / 排查类的任务'), '查看类任务的新会话重新交代不改文件');
  assert.match(input, /\[上一次途中报过的进展[^\]]*\]\n- 进展：日志里有 X_FAILED 的报错/, '途中报过的发现一并交接');
  assert.equal(input.split('[排查要求]').length, 2, '查看类任务的新会话带上排查要求，只一份');
  assert.ok(!second.call.input.includes('[排查要求]'), '接旧会话时不重复');
  assert.deepEqual(modelsIn(args), ['sonnet']);
  assert.equal(first.task.model, 'sonnet');
});

test('续接检查：阈值为 0 时不检查；上下文没记录按未知，只看空闲时间', async () => {
  const off = rig({ resumeCheck: { maxContextTokens: 0, maxIdleMin: 0 } });
  const a = await off.run({ mode: 'read', prompt: '大 CTX=900000' });
  a.task.endedAt = Date.now() - 24 * 60 * 60_000;
  const b = await off.run({ resume: a.task.id, prompt: '接着' });
  assert.ok(b.call.args.includes('--resume'), '两项都关掉 = 旧做法，总是接旧会话');
  assert.ok(!b.call.input.includes('[接续说明]'));

  const r = rig();
  r.state.data.tasks.unknown = { id: 'unknown', slug: 'unknown', chatId: 'c1', title: '没记上下文', engine: 'claude', mode: 'read', model: 'sonnet', project: r.repo, projectKey: r.repo, cwd: r.repo, status: 'done', sessionId: 'u-sid', startedAt: Date.now() - 60_000, endedAt: Date.now() - 10 * 60_000, closedAt: Date.now() };
  const u = await r.run({ resume: 'unknown', prompt: '接着' });
  assert.equal(u.call.args[u.call.args.indexOf('--resume') + 1], 'u-sid');
  // 只开了空闲检查：大会话照样接
  const idleOnly = rig({ resumeCheck: { maxContextTokens: 0, maxIdleMin: 60 } });
  const c = await idleOnly.run({ mode: 'read', prompt: '大 CTX=900000' });
  assert.ok((await idleOnly.run({ resume: c.task.id, prompt: '接着' })).call.args.includes('--resume'));
});

test('续接检查：启动参数变了（会话前缀指纹不同）且旧会话超过 3 万 token 时开新会话；指纹相同或旧会话小照旧接', async () => {
  const r = rig();
  const a = await r.run({ slug: 'fp-job', mode: 'read', prompt: '第一次 CTX=40000' });
  assert.match(a.task.prefixFp, /^[0-9a-f]{16}$/);
  const b = await r.run({ resume: 'fp-job', prompt: '接着 CTX=40000' });
  assert.ok(b.call.args.includes('--resume'), '指纹相同：照旧接');
  assert.equal(b.task.prefixFp, a.task.prefixFp);
  r.cfg.claudeArgs = [...r.cfg.claudeArgs, '--effort', 'high']; // 比如升级后配置的启动参数变了
  const c = await r.run({ resume: b.task.id, prompt: '再接着 CTX=10000' });
  assert.ok(!c.call.args.includes('--resume'));
  assert.match(c.task.freshReason, /^模型或启动参数和旧会话上次用的不一样了（旧会话约 40k token/);
  assert.match(c.call.input, /^\[接续说明\]/);
  assert.notEqual(c.task.prefixFp, a.task.prefixFp);
  assert.deepEqual(modelsIn(c.call.args), ['sonnet']);
  r.cfg.claudeArgs = [...r.cfg.claudeArgs, '--verbose'];
  const d = await r.run({ resume: c.task.id, prompt: '小会话' });
  assert.ok(d.call.args.includes('--resume'), '旧会话只有 10k：照旧接');

  const w = r.workers;
  const prev = { contextTokens: 50000, prefixFp: 'aaa', endedAt: Date.now() };
  assert.equal(w.resumeCheck(prev, Date.now(), 'aaa'), '');
  assert.match(w.resumeCheck(prev, Date.now(), 'bbb'), /模型或启动参数/);
  assert.equal(w.resumeCheck({ ...prev, prefixFp: undefined }, Date.now(), 'bbb'), '', '改版前的任务没记指纹：不比');
  r.cfg.resumeCheck = { promptChangeMinContext: 0 };
  assert.equal(w.resumeCheck(prev, Date.now(), 'bbb'), '');
  assert.notEqual(w.prefixFp('opus', 'write'), w.prefixFp('sonnet', 'write'));
  assert.equal(w.prefixFp('opus', 'write'), w.prefixFp('opus', 'read'), 'mode 不再影响权限参数');
  assert.notEqual(w.prefixFp('opus', 'write'), w.prefixFp('opus', 'read', true), '提问人起头的任务（locked）参数不同');
  assert.equal(w.prefixFp('opus', 'write'), w.prefixFp('opus', 'write'));
});

// ---------- 附加说明 ----------
test('claude 任务的指令后面附加省 token 的分工说明；tokenTips: false 退回旧说明', async () => {
  const r = rig();
  const { call } = await r.run({ mode: 'read' });
  assert.ok(call.input.includes(SPLIT_TIPS));
  assert.match(call.input, /不要用 fork/);
  assert.match(call.input, /\[省 token\] 看文件先用 grep \/ rg 定位/);
  assert.match(call.input, /git diff 先看 --stat/);
  assert.ok(SPLIT_TIPS.length < 600, `说明保持简短（现在 ${SPLIT_TIPS.length} 字）`);
  const legacy = rig({ tokenTips: false });
  const l = await legacy.run({});
  assert.ok(!l.call.input.includes('[省 token]'));
  assert.match(l.call.input, /\[分工说明\] 在这一个任务里把事情做完，不要建议另开任务。需要并行或分工时用你自己的 subagent/);
});

// ---------- 对外：开始那行、/status、router 提示词 ----------
test('「▶ 已开始」带上模型；换了新会话时说明原因；/status 的进行中带模型；router 提示词讲 model 的用法', async () => {
  const r = rig();
  const sent = [];
  let seq = 0;
  const send = async (chatId, text, opts = {}) => { sent.push({ text, ...opts }); return `m${++seq}`; };
  const cfg = { router: { tools: [], ackAfterSec: 999, timeoutSec: 30 }, worker: r.cfg, feishu: { allowedOpenIds: ['owner'] }, autoUpdate: { enabled: false } };
  const router = new Router(cfg, r.state, r.workers, send);
  router.pinner = async () => {};
  await router.startTasks('c1', [{ prompt: '查 CTX=200000', slug: 'look', title: '看看', mode: 'read', cwd: '', resume: '' }], { senderId: 'owner' });
  assert.match(sent[0].text, /^▶ look 看看（claude · sonnet · 排查 · /);
  const d = buildDigest({ tasks: Object.values(r.state.data.tasks) });
  assert.match(d.text, /· look {2}看看（sonnet，/);
  await until(() => r.state.data.tasks.look.status !== 'running', '任务结束');

  sent.length = 0;
  await router.startTasks('c1', [{ prompt: '接着看', title: '接着看', mode: 'write', cwd: '', resume: 'look', slug: '' }], { senderId: 'owner' });
  assert.equal(sent[0].replyTo, 'm1', '留在原话题');
  assert.match(sent[0].text, /^▶ look-2 已开始（接着 look，sonnet）：接着看\n旧会话过大（约 200k token，上限 100k），已换新会话并带上原任务的指令和上次的结果。$/);
  await until(() => r.state.data.tasks['look-2'].status !== 'running', '任务结束');

  await router.launchSpec('c1');
  const sys = fs.readFileSync(path.join(paths.routerCwd, 'system-c1.txt'), 'utf8');
  assert.match(sys, /- model 可选，只对 claude 引擎有效：系统按 mode 自动选模型（只读任务用 sonnet，改代码的用 opus），平常不用写。/);
  assert.match(sys, /明显很难的活（大范围重构、疑难 bug、核心流程改造）才写 model="fable"/);
});

// ---------- codex 续接的参数 ----------
// codex exec resume 不认 --sandbox / --profile / --cd / --add-dir 等（按 codex-cli 0.177 的 --help 核对）
const RESUME_UNSUPPORTED = ['--sandbox', '-s', '--profile', '-p', '--cd', '-C', '--add-dir', '--oss', '--local-provider', '--approve-for-me', '--color'];

test('resumeCodexArgs：--sandbox / -s（含 --sandbox=x 写法）换成 -c sandbox_mode，resume 不支持的参数去掉，其余照传', async () => {
  const { resumeCodexArgs } = await import('../src/workers.mjs');
  assert.deepEqual(resumeCodexArgs(['--sandbox', 'danger-full-access']), ['-c', 'sandbox_mode="danger-full-access"']);
  assert.deepEqual(resumeCodexArgs(['-s', 'read-only']), ['-c', 'sandbox_mode="read-only"']);
  assert.deepEqual(resumeCodexArgs(['--sandbox=workspace-write', '-c', 'sandbox_workspace_write.network_access=true']),
    ['-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.network_access=true']);
  assert.deepEqual(resumeCodexArgs(['--profile', 'x', '-C', '/a', '--add-dir=/b', '--oss', '--color', 'never', '-m', 'gpt-5', '--dangerously-bypass-approvals-and-sandbox']),
    ['-m', 'gpt-5', '--dangerously-bypass-approvals-and-sandbox']);
  assert.deepEqual(resumeCodexArgs([]), []);
  assert.deepEqual(resumeCodexArgs(), []);
});

test('codex 新开任务的参数不变；续接时不带 resume 不支持的参数，沙箱用 -c sandbox_mode 保持一致（只读任务续接仍是 read-only）', async () => {
  const r = rig();
  const before = calls().length;
  const fresh = r.workers.start({ chatId: 'c1', cwd: r.repo, title: 'codex', mode: 'write', prompt: '做', engine: 'codex' });
  await until(() => fresh.status !== 'running', 'codex 新任务结束');
  const nc = calls().slice(before).find((x) => x.codex);
  const out = nc.args[nc.args.indexOf('-o') + 1];
  assert.deepEqual(nc.args, ['exec', '--skip-git-repo-check', '--json', '-o', out, '--sandbox', 'danger-full-access', '-']);

  const SID = { 'cx-open': '01a2d1f9-0bbf-7071-b2e6-89aa3e7b7cc5', 'cx-lock': '01a2d1f9-37e2-7b20-9ca6-dffbc1559dd7', 'cx-custom': '01a2d1f9-5a10-7c31-8d42-3f9b6c1e7a05' };
  const old = (id, locked) => ({ id, slug: id, chatId: 'c1', title: '旧', engine: 'codex', mode: locked ? 'read' : 'write', locked, project: r.repo, projectKey: r.repo, cwd: r.repo, status: 'done', sessionId: SID[id], startedAt: Date.now() - 60_000, endedAt: Date.now() - 30_000, closedAt: Date.now() });
  for (const [id, locked, mode] of [['cx-open', false, 'danger-full-access'], ['cx-lock', true, 'read-only']]) {
    r.state.data.tasks[id] = old(id, locked);
    const b = calls().length;
    const t = r.workers.start({ chatId: 'c1', cwd: r.repo, title: '续', mode: locked ? 'read' : 'write', prompt: '接着', engine: 'codex', resume: id });
    await until(() => t.status !== 'running', `续接 ${id} 结束`);
    const rc = calls().slice(b).find((x) => x.codex);
    assert.ok(rc, `${id} 启动了 codex`);
    assert.deepEqual(rc.args.slice(0, 3), ['exec', 'resume', SID[id]]);
    for (const bad of RESUME_UNSUPPORTED) assert.ok(!rc.args.some((a) => a === bad || a.startsWith(`${bad}=`)), `${id} 续接参数里不该有 ${bad}：${rc.args.join(' ')}`);
    const ci = rc.args.indexOf('-c');
    assert.equal(rc.args[ci + 1], `sandbox_mode="${mode}"`);
    assert.equal(rc.args[rc.args.length - 1], '-');
  }

  // 自己配了 codexArgs：新开照原样传，续接时 --sandbox 换成 -c，别的 -c 照传
  const custom = rig({ codexArgs: ['--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true'] });
  custom.state.data.tasks['cx-custom'] = { ...old('cx-custom', false), project: custom.repo, projectKey: custom.repo, cwd: custom.repo };
  const b2 = calls().length;
  const t2 = custom.workers.start({ chatId: 'c1', cwd: custom.repo, title: '续', mode: 'write', prompt: '接着', engine: 'codex', resume: 'cx-custom' });
  await until(() => t2.status !== 'running', '自定义参数续接结束');
  const cc = calls().slice(b2).find((x) => x.codex);
  assert.deepEqual(cc.args.slice(-5), ['-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.network_access=true', '-']);
});
