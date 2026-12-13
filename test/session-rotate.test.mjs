// 会话前缀（系统提示词、工具、模型等启动参数）变了且旧会话不小时换新会话：指纹与会话记录的工具函数、router 的换会话流程。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-rotate-')));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config'); // 会话记录从这里找，不碰真的 ~/.claude
// 假的 claude：记下参数和输入。json 输出 = 小模型调用（交接摘要）；stream-json 输出 = router 一轮，上下文大小取输入里最后一个 CTX=数字
const bin = path.join(tmp, 'bin');
const callLog = path.join(tmp, 'calls.log');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('  --system-prompt-snapshot <on|off>'); process.exit(0); }
const val = (f) => { const i = args.indexOf(f); return i < 0 ? '' : args[i + 1]; };
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const sid = val('--resume') || val('--session-id') || 'sid-x';
function answer(input) {
  fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify({ args, input }) + '\\n');
  if (val('--output-format') === 'json') {
    const text = input.includes('NOSUMMARY') ? '写不出来' : '<summary>交接：用户在做登录功能</summary>';
    return out({ type: 'result', is_error: false, result: text, session_id: sid });
  }
  const ctx = Number(([...input.matchAll(/CTX=(\\d+)/g)].pop() || [])[1] || 10);
  const text = '<reply>收到</reply>';
  const usage = (n) => ({ input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: n - 2 });
  out({ type: 'system', subtype: 'init', session_id: sid });
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
  out({ type: 'assistant', parent_tool_use_id: null, message: { usage: usage(ctx - 100), content: [{ type: 'tool_use', name: 'Read', input: {} }] } });
  out({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { usage: usage(900000), content: [{ type: 'text', text: '子代理' }] } });
  out({ type: 'assistant', parent_tool_use_id: null, message: { usage: usage(ctx), content: [{ type: 'text', text }] } });
  // result 的 usage 是这一轮所有调用加起来的，不该当成上下文
  out({ type: 'result', is_error: false, result: text, session_id: sid, usage: usage(ctx * 3 + 900000) });
}
if (val('--input-format') === 'stream-json') {
  let buf = '';
  process.stdin.on('data', (d) => { buf += d; const ls = buf.split('\\n'); buf = ls.pop(); for (const l of ls) if (l.trim()) answer(JSON.parse(l).message.content); });
  process.stdin.on('end', () => process.exit(0));
} else {
  let input = '';
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', () => { answer(input); process.exit(0); });
}
`, { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const root = path.join(tmp, 'ws');
fs.mkdirSync(root, { recursive: true });

const { Router } = await import('../src/router.mjs');
const { DEFAULT_CONFIG, ROTATE_DEFAULTS, ensureHome, paths } = await import('../src/config.mjs');
const { prefixFingerprint, fileDigest, promptChangeMin, findTranscript, transcriptTail } = await import('../src/session-prefix.mjs');
ensureHome();

const calls = () => (fs.existsSync(callLog) ? fs.readFileSync(callLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const argOf = (args, flag) => args[args.indexOf(flag) + 1];
const projectsDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects');
const jsonl = (entries) => `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
/** 按 claude 的规则把 router 会话的记录写到 <配置目录>/projects/<工作目录改写>/<会话 id>.jsonl。 */
function writeTranscript(sid, entries) {
  const dir = path.join(projectsDir, paths.routerCwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), jsonl(entries));
}

let projSeq = 0;
/** 每个用例绑定一个自己的项目目录：往里写 CLAUDE.md 就等于系统提示词变了（项目说明在系统提示词里）。 */
function setup({ persistent = false, rotate } = {}) {
  const proj = path.join(root, `proj${++projSeq}`);
  fs.mkdirSync(proj, { recursive: true });
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.feishu.allowedOpenIds = ['owner'];
  cfg.worker.workspaceRoot = root;
  Object.assign(cfg.router, { ackAfterSec: 999, timeoutSec: 5, debounceMs: 0, persistent: { ...cfg.router.persistent, enabled: persistent } });
  if (rotate) cfg.router.rotate = rotate;
  const state = { data: { sessions: {}, tasks: {}, bindings: { c1: proj }, anchors: {}, inbox: [], pendingStarts: [], lookups: {}, sent: {} }, save() {} };
  const workers = {
    lookupCfg: { maxChain: 3 }, recent: () => [], pendingApprovals: () => [], cancel: () => false, markAsked() {}, lookupsRunning: () => [],
    startLookup: (l) => ({ ...l, startedAt: Date.now() }), start: (t) => ({ id: t.slug || 'task-1', title: t.title, engine: 'claude', mode: t.mode, project: '/p' }),
  };
  const router = new Router(cfg, state, workers, async () => 'm1');
  const say = (text, msgId) => router.enqueue('c1', `[用户消息]\n${text}`, { msgId, owner: true });
  return { router, state, cfg, proj, say };
}

// ---------- 工具函数 ----------
test('prefixFingerprint：同样的输入同样的指纹；任何一部分或分段变了指纹就变', () => {
  const fp = prefixFingerprint(['--model', 'opus'], 'sys', 'abc');
  assert.match(fp, /^[0-9a-f]{16}$/);
  assert.equal(prefixFingerprint(['--model', 'opus'], 'sys', 'abc'), fp);
  assert.notEqual(prefixFingerprint(['--model', 'sonnet'], 'sys', 'abc'), fp);
  assert.notEqual(prefixFingerprint('ab', 'c'), prefixFingerprint('a', 'bc'));
  assert.equal(fileDigest(path.join(tmp, 'nope.txt')), '');
  fs.writeFileSync(path.join(tmp, 'd.txt'), 'x');
  assert.match(fileDigest(path.join(tmp, 'd.txt')), /^[0-9a-f]{16}$/);
});

test('promptChangeMin：没配置用缺省值；0、负数、非数字 = 关掉；字符串数字照收', () => {
  assert.equal(promptChangeMin(undefined, 30000), 30000);
  assert.equal(promptChangeMin({}, 30000), 30000);
  assert.equal(promptChangeMin({ promptChangeMinContext: null }, 30000), 30000);
  assert.equal(promptChangeMin({ promptChangeMinContext: 0 }, 30000), 0);
  assert.equal(promptChangeMin({ promptChangeMinContext: -5 }, 30000), 0);
  assert.equal(promptChangeMin({ promptChangeMinContext: 'abc' }, 30000), 0);
  assert.equal(promptChangeMin({ promptChangeMinContext: '50000' }, 30000), 50000);
});

test('findTranscript：先按工作目录找，找不到在 projects 下各目录里找；会话 id 不合法或找不到返回空', () => {
  const a = path.join(projectsDir, '-some-cwd');
  const b = path.join(projectsDir, '-other');
  fs.mkdirSync(a, { recursive: true });
  fs.mkdirSync(b, { recursive: true });
  fs.writeFileSync(path.join(a, 'aaaaaaaa-1111.jsonl'), '');
  fs.writeFileSync(path.join(b, 'bbbbbbbb-2222.jsonl'), '');
  assert.equal(findTranscript('aaaaaaaa-1111', '/some/cwd'), path.join(a, 'aaaaaaaa-1111.jsonl'));
  assert.equal(findTranscript('bbbbbbbb-2222', '/some/cwd'), path.join(b, 'bbbbbbbb-2222.jsonl'));
  assert.equal(findTranscript('cccccccc-3333', '/some/cwd'), '');
  assert.equal(findTranscript('../../etc/passwd', '/some/cwd'), '');
  assert.equal(findTranscript('', '/some/cwd'), '');
});

test('transcriptTail：只取对话文字（工具调用记名字，工具结果、思考、meta、子代理不要），去掉状态块，单条截断，总长超出时丢较早的', () => {
  const file = path.join(tmp, 'tail.jsonl');
  fs.writeFileSync(file, jsonl([
    { type: 'summary', summary: 'x' },
    { type: 'user', isMeta: true, message: { content: 'META' } },
    { type: 'user', message: { content: '[用户消息]\n第一句\n\n【当前项目】/p\n\n【任务状态】（没有任务）' } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'THINK' }, { type: 'text', text: '<reply>好</reply>' }, { type: 'tool_use', name: 'Read', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'RESULT' }] } },
    { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'SIDE' }] } },
    { type: 'user', message: { content: `长${'字'.repeat(50)}` } },
  ]) + 'not json\n');
  const all = transcriptTail(file, { perMsg: 30 });
  const last = `〔输入〕长${'字'.repeat(29)}…（截断）`;
  assert.equal(all, `〔输入〕[用户消息]\n第一句\n\n〔回复〕<reply>好</reply>\n（调用工具 Read）\n\n${last}`);
  assert.doesNotMatch(all, /META|THINK|RESULT|SIDE|【当前项目】/);
  // 总长有限：留最近的
  assert.equal(transcriptTail(file, { perMsg: 30, maxChars: 40 }), last);
  // 只读末尾一段：第一行可能不完整，丢掉
  assert.equal(transcriptTail(file, { perMsg: 30, readBytes: 250 }), last);
  assert.equal(transcriptTail(path.join(tmp, 'missing.jsonl')), '');
});

test('缺省配置：router.rotate 带上提示词变了的门槛 3 万 token 和写摘要的小模型', () => {
  assert.deepEqual(DEFAULT_CONFIG.router.rotate, { maxContextTokens: 120000, summaryTimeoutSec: 120, promptChangeMinContext: 30000, summaryModel: 'haiku' });
  assert.deepEqual(ROTATE_DEFAULTS, DEFAULT_CONFIG.router.rotate);
});

// ---------- router ----------
for (const persistent of [false, true]) {
  test(`系统提示词变了且旧会话超过 3 万 token：不续接，小模型读会话记录写摘要，换新会话带上（${persistent ? '常驻进程' : '单轮进程'}）`, async () => {
    const { router, state, proj, say } = setup({ persistent });
    await say('一 CTX=20000', 'u1'); // 第一轮≈固定前缀
    await say('二 CTX=60000', 'u2'); // 之后积累了 4 万的对话
    const sid1 = state.data.sessions.c1;
    const { fp: fp1, base, ctx, turns } = state.data.sessionStats.c1;
    assert.deepEqual({ base, ctx, turns }, { base: 20000, ctx: 60000, turns: 2 }, '上下文取主循环最后一次调用，不是 result 里加总的');
    assert.match(fp1, /^[0-9a-f]{40}$/);
    writeTranscript(sid1, [
      { type: 'user', message: { content: '[用户消息]\n帮我看看登录为什么失败\n\n【当前项目】/x\n\n【任务状态】（没有任务）' } },
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'THINK' }, { type: 'text', text: '<reply>我派个任务去查</reply>' }] } },
    ]);
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# 新规矩\n'); // 等同于升级后系统提示词变了
    const n = calls().length;
    await say('三 CTX=500', 'u3');
    const mine = calls().slice(n);
    assert.equal(mine.length, 2, '一次写摘要，一次正常的一轮');
    const [sum, main] = mine;
    assert.ok(!sum.args.includes('--resume'), '写摘要不续接旧会话');
    assert.equal(argOf(sum.args, '--model'), 'haiku');
    assert.equal(argOf(sum.args, '--tools'), '');
    assert.equal(sum.input, '[下面是旧会话最后一段对话的记录，请据此写交接摘要]\n〔输入〕[用户消息]\n帮我看看登录为什么失败\n\n〔回复〕<reply>我派个任务去查</reply>');
    const sid2 = state.data.sessions.c1;
    assert.notEqual(sid2, sid1);
    assert.ok(!main.args.includes('--resume'));
    assert.equal(argOf(main.args, '--session-id'), sid2);
    assert.match(main.input, /^\[系统：bot 升级等原因让你的提示词或启动参数变了，[^\n]*已经换成新的会话。[^\n]*\]\n交接：用户在做登录功能\n\n\[摘要到此为止，下面是这一轮的输入\]\n\[用户消息\]\n三 CTX=500/);
    assert.equal(state.data.handover.c1, undefined, '新会话第一轮成功后摘要不再带');
    assert.equal(state.data.sessionStats.c1.sid, sid2);
    assert.notEqual(state.data.sessionStats.c1.fp, fp1);
    assert.deepEqual([state.data.sessionStats.c1.base, state.data.sessionStats.c1.ctx], [500, 500]);
    // 下一轮照常接新会话
    await say('四 CTX=600', 'u4');
    const last = calls().at(-1);
    assert.equal(calls().length, n + 3);
    assert.equal(argOf(last.args, persistent ? '--session-id' : '--resume'), sid2);
    assert.doesNotMatch(last.input, /已经换成新的会话/);
    await router.drain();
  });
}

test('提示词变了但旧会话第一轮之后的对话不到门槛（第一轮本身再大也不算）：照常续接，记下新指纹', async () => {
  const { router, state, proj, say } = setup();
  await say('一 CTX=40000', 'u1'); // 前缀很大（比如项目说明很长）
  await say('二 CTX=65000', 'u2'); // 对话 2.5 万
  const sid1 = state.data.sessions.c1;
  const fp1 = state.data.sessionStats.c1.fp;
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# 新规矩\n');
  const n = calls().length;
  await say('三 CTX=65000', 'u3');
  const mine = calls().slice(n);
  assert.equal(mine.length, 1);
  assert.equal(argOf(mine[0].args, '--resume'), sid1);
  assert.doesNotMatch(mine[0].input, /已经换成新的会话/);
  assert.notEqual(state.data.sessionStats.c1.fp, fp1);
  await router.drain();
});

test('promptChangeReason：指纹没变、旧会话没记指纹（改版前的）、指纹记的不是当前会话、门槛为 0 时都不换', () => {
  const { router, state, cfg } = setup();
  state.data.sessions.c1 = 'sid-old';
  state.data.sessionStats = { c1: { sid: 'sid-old', turns: 3, ctx: 50000, fp: 'a'.repeat(40) } };
  assert.match(router.promptChangeReason('c1', { key: 'b'.repeat(40) }), /aaaaaaaaaaaa -> bbbbbbbbbbbb, old session sid-old ~50000 tokens, ~50000 beyond its first turn \(threshold 30000\)/, '没记第一轮的按 0 算');
  assert.equal(router.promptChangeReason('c1', { key: 'a'.repeat(40) }), '');
  state.data.sessionStats.c1.base = 20000;
  assert.equal(router.promptChangeReason('c1', { key: 'b'.repeat(40) }), '', '对话刚好等于门槛不换');
  state.data.sessionStats.c1.base = 19999;
  assert.match(router.promptChangeReason('c1', { key: 'b'.repeat(40) }), /~30001 beyond its first turn/);
  delete state.data.sessionStats.c1.base;
  state.data.sessionStats.c1.sid = 'sid-older';
  assert.equal(router.promptChangeReason('c1', { key: 'b'.repeat(40) }), '');
  state.data.sessionStats.c1.sid = 'sid-old';
  delete state.data.sessionStats.c1.fp;
  assert.equal(router.promptChangeReason('c1', { key: 'b'.repeat(40) }), '');
  state.data.sessionStats.c1.fp = 'a'.repeat(40);
  cfg.router.rotate = { ...ROTATE_DEFAULTS, promptChangeMinContext: 0 };
  assert.equal(router.promptChangeReason('c1', { key: 'b'.repeat(40) }), '');
  cfg.router.rotate = { maxContextTokens: 120000 }; // 旧配置文件里没有这一项：用缺省门槛
  assert.notEqual(router.promptChangeReason('c1', { key: 'b'.repeat(40) }), '');
  delete state.data.sessions.c1;
  assert.equal(router.promptChangeReason('c1', { key: 'b'.repeat(40) }), '');
});

test('「会话过长」的摘要已经备好时不再另写摘要；写摘要时会话被换掉（/new）就作罢', async () => {
  const { router, state } = setup();
  state.data.sessions.c1 = 'sid-old';
  state.data.sessionStats = { c1: { sid: 'sid-old', turns: 3, ctx: 200000, fp: 'a'.repeat(40) } };
  state.data.handover = { c1: { from: 'sid-old', summary: '过长摘要', at: Date.now() } };
  const n = calls().length;
  await router.rotateOnPromptChange('c1', { key: 'b'.repeat(40) });
  assert.equal(calls().length, n);
  assert.equal(state.data.handover.c1.summary, '过长摘要');

  delete state.data.handover.c1;
  const orig = router.transcriptSummary;
  router.transcriptSummary = async () => { router.reset('c1'); return { summary: 's', how: 'x' }; };
  await router.rotateOnPromptChange('c1', { key: 'b'.repeat(40) });
  assert.equal(state.data.handover.c1, undefined);
  router.transcriptSummary = orig;
});

test('transcriptSummary：小模型没写出 <summary> 用会话记录末尾的原文；会话记录也找不到用主聊天流里最近的消息', async () => {
  const { router, state } = setup();
  writeTranscript('feedface-0001', [{ type: 'user', message: { content: 'NOSUMMARY 用户问了部署的事' } }, { type: 'assistant', message: { content: '<reply>已经派了</reply>' } }]);
  const raw = await router.transcriptSummary('c1', 'feedface-0001');
  assert.equal(raw.how, 'raw transcript tail');
  assert.equal(raw.summary, '（没能生成摘要。下面是旧会话最后几段对话的原文，可能从中间开始：）\n〔输入〕NOSUMMARY 用户问了部署的事\n\n〔回复〕<reply>已经派了</reply>');

  state.data.sent.c1 = [{ at: 1, who: '用户', text: '最近说的话' }];
  const n = calls().length;
  const none = await router.transcriptSummary('c1', 'feedface-0002');
  assert.equal(calls().length, n, '没有会话记录就不叫小模型');
  assert.equal(none.how, 'recent chat messages');
  assert.equal(none.summary, '（没能生成摘要，也没找到旧会话的记录。主聊天流里最近的消息：）\n用户：最近说的话');
});
