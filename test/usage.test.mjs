// 周额度：解析 /usage 的输出、容错、退回读 claude 的缓存、按需刷新不阻塞也不重复、阈值只提醒一次、撞限提示、router 接线。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-usage-')));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
process.env.FAKE_USAGE_DIR = tmp;

// 实测 /usage 输出（脱敏）：assistant 事件带 usage_report；两条限额的重置时间在整点前后几百毫秒浮动
const SAMPLE_ASSISTANT = {
  type: 'assistant',
  message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Current week (all models): 27% used' }], usage: { input_tokens: 0, output_tokens: 0 } },
  local_command_run: { command: 'usage', args: '' },
  session_id: 's-usage',
  usage_report: {
    session: { total_cost_usd: 0, total_api_duration_ms: 0, model_usage: {} },
    rate_limits: {
      limits: [
        { kind: 'weekly_all', group: 'weekly', percent: 27, resets_at: '2026-12-19T17:59:59.818470+00:00', scope: null, severity: 'normal', is_active: false },
        { kind: 'weekly_scoped', group: 'weekly', percent: 49, resets_at: '2026-12-19T18:00:00.493367+00:00', scope: { model: { display_name: 'Fable' }, surface: null }, severity: 'normal', is_active: true },
      ],
      extra_usage: { is_enabled: false, monthly_limit: 500, used_credits: 0, utilization: 0, currency: 'SGD' },
    },
  },
};
const RESET_SEC = Date.parse('2026-12-19T18:00:00Z') / 1000;

// 假的 claude：/usage 按 mode 文件输出；router 单轮（stdin 输入）可以模拟撞限
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('  --model <model>'); process.exit(0); }
const dir = process.env.FAKE_USAGE_DIR;
fs.appendFileSync(dir + '/calls.log', JSON.stringify(args) + '\\n');
const mode = fs.existsSync(dir + '/mode') ? fs.readFileSync(dir + '/mode', 'utf8').trim() : 'ok';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (mode === 'hang') { setInterval(() => {}, 1000); return; }
if (args.includes('/usage')) {
  out({ type: 'system', subtype: 'init', session_id: 's-usage' });
  if (mode === 'ok') out(${JSON.stringify(SAMPLE_ASSISTANT)});
  if (mode === 'odd') { process.stdout.write('not json usage_report\\n'); out({ type: 'assistant', usage_report: { rate_limits: { limits: [{ kind: 'weekly_all' }] } } }); }
  out({ type: 'result', subtype: 'success', is_error: false, result: 'text', total_cost_usd: 0, num_turns: 0 });
  process.exit(0);
}
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  out({ type: 'system', subtype: 'init', session_id: 's1' });
  if (mode === 'ratelimit') {
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: ${RESET_SEC}, rateLimitType: 'seven_day' }, session_id: 's1' });
    out({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit", session_id: 's1' });
  } else {
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: ${RESET_SEC} }, session_id: 's1' });
    out({ type: 'result', subtype: 'success', is_error: false, result: '<reply>好</reply>', session_id: 's1' });
  }
  process.exit(0);
});
`, { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const setMode = (m) => fs.writeFileSync(path.join(tmp, 'mode'), m);
const fakeCalls = () => (fs.existsSync(path.join(tmp, 'calls.log')) ? fs.readFileSync(path.join(tmp, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

const U = await import('../src/usage.mjs');
const { Router } = await import('../src/router.mjs');
const { runClaudeStream } = await import('../src/claude-proc.mjs');
const { DEFAULT_CONFIG, ensureHome } = await import('../src/config.mjs');
ensureHome();

const TZ = 'Asia/Shanghai';
const NOW = Date.parse('2026-12-13T09:10:00Z');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 3000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('等待超时'); await sleep(5); } };
const memState = (data = {}) => ({ data: { sessions: {}, tasks: {}, bindings: {}, anchors: {}, inbox: [], pendingStarts: [], lookups: {}, ...data }, saves: 0, save() { this.saves++; } });
const snapOf = (limits, extra = {}) => ({ limits: limits.map(([kind, percent, resetsAt, model = '']) => ({ kind, group: 'weekly', percent, resetsAt, model })), extraUsage: false, fetchedAt: NOW, source: 'live', ...extra });

// ---- 解析与容错 ----

test('解析 /usage 的 stream-json：限额、模型名、重置时间、额外用量', () => {
  const text = [JSON.stringify({ type: 'system', subtype: 'init' }), JSON.stringify(SAMPLE_ASSISTANT), JSON.stringify({ type: 'result', result: 'x' })].join('\n');
  const r = U.parseUsageStream(text);
  assert.deepEqual(r.limits.map((l) => [l.kind, l.percent, l.model]), [['weekly_all', 27, ''], ['weekly_scoped', 49, 'Fable']]);
  assert.equal(r.limits[0].resetsAt, '2026-12-19T17:59:59.818470+00:00');
  assert.equal(r.extraUsage, false);
});

test('容错：坏行、缺字段、类型不对都不抛错，只当没取到', () => {
  for (const bad of [undefined, null, '', 'not json', '{"usage_report": 1}', JSON.stringify({ usage_report: null }), JSON.stringify({ usage_report: { rate_limits: null } }),
    JSON.stringify({ usage_report: { rate_limits: { limits: 'x' } } }), JSON.stringify({ usage_report: { rate_limits: { limits: [null, 1, 'a', { kind: 'weekly_all' }, { percent: '50' }] } } })]) {
    assert.equal(U.parseUsageStream(bad), null, String(bad));
  }
  // 部分可用：缺 scope、缺重置时间、extra_usage 不是对象
  const r = U.normalizeRateLimits({ limits: [{ percent: 12 }, { kind: 'weekly_scoped', percent: 30, scope: { model: null } }, { kind: 'session', percent: 5, scope: 'x' }], extra_usage: 'yes' });
  assert.deepEqual(r.limits.map((l) => [l.kind, l.percent, l.model, l.resetsAt]), [['', 12, '', ''], ['weekly_scoped', 30, '', ''], ['session', 5, '', '']]);
  assert.equal(r.extraUsage, null);
  assert.equal(U.usageLine({ ...r, fetchedAt: NOW }, { now: NOW, timeZone: TZ }), '【周额度】其他已用 12%，部分模型已用 30%，5 小时窗口已用 5%（刚取的数据）');
  assert.equal(U.normalizeRateLimits({ limits: [{ kind: 'weekly_scoped', percent: 1, scope: { model: null, surface: { display_name: 'Claude Code' } } }] }).limits[0].model, 'Claude Code');
  assert.equal(U.usageLine(null), '');
  assert.equal(U.usageLine({ limits: 'x' }), '');
});

test('退回读 ~/.claude.json：只取 cachedUsageUtilization，带 fetchedAtMs；文件缺失或损坏返回 null', async () => {
  const file = path.join(tmp, 'claude-state.json');
  fs.writeFileSync(file, JSON.stringify({
    projects: { '/x': { history: ['不该被读出来'] } },
    cachedUsageUtilization: { fetchedAtMs: NOW - 2 * 3600_000, accountUuid: 'redacted', utilization: { five_hour: null, limits: [{ kind: 'weekly_all', percent: 20, percent_precise: 19.1, resets_at: '2026-12-19T17:59:59Z', scope: null }], extra_usage: { is_enabled: false } } },
  }));
  const c = await U.readCachedUsage(file);
  assert.deepEqual(Object.keys(c).sort(), ['extraUsage', 'fetchedAt', 'limits', 'source']);
  assert.equal(c.source, 'cache');
  assert.equal(c.fetchedAt, NOW - 2 * 3600_000);
  assert.equal(c.limits[0].percent, 20);
  assert.equal(U.usageLine(c, { now: NOW, timeZone: TZ }), '【周额度】全部模型已用 20%，12-20 02:00 重置；额外用量未开启（2 小时前的数据，来自 claude 的本地缓存）');
  assert.equal(await U.readCachedUsage(path.join(tmp, 'missing.json')), null);
  fs.writeFileSync(path.join(tmp, 'broken.json'), '{ not json');
  assert.equal(await U.readCachedUsage(path.join(tmp, 'broken.json')), null);
  fs.writeFileSync(path.join(tmp, 'nocache.json'), JSON.stringify({ cachedUsageUtilization: { utilization: { limits: [] } } }));
  assert.equal(await U.readCachedUsage(path.join(tmp, 'nocache.json')), null);
});

test('那一行：按时区显示、重置时间取整到分钟、数据多旧；重置时间不同各自标；过了重置时间提示不准', () => {
  const s = U.parseUsageStream(JSON.stringify(SAMPLE_ASSISTANT));
  assert.equal(U.usageLine({ ...s, fetchedAt: NOW - 3 * 60_000, source: 'live' }, { now: NOW, timeZone: TZ }),
    '【周额度】全部模型已用 27%，Fable 已用 49%，12-20 02:00 重置；额外用量未开启（3 分钟前的数据）');
  assert.equal(U.usageLine({ ...s, fetchedAt: NOW, source: 'live' }, { now: NOW, timeZone: 'UTC' }),
    '【周额度】全部模型已用 27%，Fable 已用 49%，12-19 18:00 重置；额外用量未开启（刚取的数据）');
  const mixed = snapOf([['weekly_all', 27, '2026-12-19T18:00:00Z'], ['session', 80, '2026-12-13T12:00:00Z']], { extraUsage: true, fetchedAt: NOW - 3 * 86400_000 });
  assert.equal(U.usageLine(mixed, { now: NOW, timeZone: TZ }), '【周额度】全部模型已用 27%（12-20 02:00 重置），5 小时窗口已用 80%（12-13 20:00 重置）；额外用量已开启（3 天前的数据）');
  const old = snapOf([['weekly_all', 95, '2026-12-12T18:00:00Z']], { fetchedAt: NOW - 30 * 3600_000 });
  assert.match(U.usageLine(old, { now: NOW, timeZone: TZ }), /早于上次重置，数字已经不准.*30 小时前的数据/);
  // 时区写错了退回本机时区，不抛错
  assert.match(U.fmtTime(NOW, 'Not/AZone'), /^\d\d-\d\d \d\d:\d\d$/);
});

// ---- 实时取数（假 claude）----

test('实时取数：参数是实测过的那一套；没有 usage_report、输出怪异、超时都报错', async () => {
  setMode('ok');
  const r = await U.fetchLiveUsage({ timeoutSec: 10 });
  assert.equal(r.source, 'live');
  assert.deepEqual(r.limits.map((l) => l.percent), [27, 49]);
  assert.ok(Math.abs(r.fetchedAt - Date.now()) < 5000);
  assert.deepEqual(fakeCalls().at(-1), ['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence']);
  setMode('empty');
  await assert.rejects(U.fetchLiveUsage({ timeoutSec: 10 }), /没有 usage_report/);
  setMode('odd');
  await assert.rejects(U.fetchLiveUsage({ timeoutSec: 10 }), /没有 usage_report/);
  setMode('hang');
  const t0 = Date.now();
  await assert.rejects(U.fetchLiveUsage({ timeoutSec: 1 }), /超时/);
  assert.ok(Date.now() - t0 < 4000);
  setMode('ok');
});

// ---- 按需刷新 ----

/** fetchLive 换成可控的假函数：每次调用返回一个由测试决定何时完成的 Promise。 */
function controlled() {
  const calls = [];
  const fetchLive = () => new Promise((resolve, reject) => { calls.push({ resolve, reject }); });
  return { calls, fetchLive };
}

test('按需刷新：line() 立刻返回、不等取数；刷新中不重复；没过 refreshMin 不再取；过了再取', async () => {
  let now = NOW;
  const { calls, fetchLive } = controlled();
  const state = memState();
  const m = new U.UsageMeter({ cfg: { refreshMin: 5, timeZone: TZ, alertAt: [] }, state, fetchLive, readCache: async () => null, now: () => now });
  const t0 = Date.now();
  assert.equal(m.line('c1'), '【周额度】正在读取，这一轮还没有数据');
  assert.ok(Date.now() - t0 < 50);
  assert.equal(calls.length, 0, '取数放到这一轮之后才开始');
  for (let i = 0; i < 5; i++) m.line('c1');
  await until(() => calls.length === 1);
  await sleep(20);
  assert.equal(calls.length, 1, '同一时间只有一个刷新');
  calls[0].resolve({ ...U.parseUsageStream(JSON.stringify(SAMPLE_ASSISTANT)), fetchedAt: now, source: 'live' });
  await until(() => !m.refreshing);
  assert.equal(m.line('c1'), '【周额度】全部模型已用 27%，Fable 已用 49%，12-20 02:00 重置；额外用量未开启（刚取的数据）');
  assert.ok(state.data.usage.snap, '最近的数据存进状态，重启后还在');
  now += 4 * 60_000;
  assert.match(m.line('c1'), /4 分钟前的数据/);
  await sleep(20);
  assert.equal(calls.length, 1, '没过 refreshMin 不取');
  now += 2 * 60_000;
  m.line('c1');
  await until(() => calls.length === 2);
  calls[1].reject(new Error('boom'));
  await until(() => !m.refreshing);
  assert.match(m.line('c1'), /6 分钟前的数据/, '失败了留着旧数据');
  await sleep(20);
  assert.equal(calls.length, 2, '失败后也等 refreshMin 再试，不是每轮都试');
});

test('实时取不到就退回 claude 的缓存（比手上的新才用）；都没有就保持没有，不抛错', async () => {
  let now = NOW;
  let cache = { ...snapOf([['weekly_all', 33, '2026-12-19T18:00:00Z']]), fetchedAt: NOW - 3600_000, source: 'cache' };
  const logs = [];
  const m = new U.UsageMeter({ cfg: { refreshMin: 5, timeZone: TZ, alertAt: [] }, state: memState(), fetchLive: async () => { throw new Error('no claude'); }, readCache: async () => cache, now: () => now, log: (...a) => logs.push(a.join(' ')) });
  await m.maybeRefresh('c1');
  assert.equal(m.line('c1'), '【周额度】全部模型已用 33%，12-20 02:00 重置；额外用量未开启（1 小时前的数据，来自 claude 的本地缓存）');
  assert.ok(logs.some((l) => /falling back/.test(l)));
  // 缓存比手上的旧：不换
  now += 10 * 60_000;
  cache = { ...cache, limits: [{ ...cache.limits[0], percent: 1 }], fetchedAt: NOW - 2 * 3600_000 };
  await m.maybeRefresh('c1');
  assert.match(m.line('c1'), /已用 33%/);
  // 实时返回的东西不像样、缓存也没有
  const m2 = new U.UsageMeter({ cfg: { refreshMin: 5 }, state: memState(), fetchLive: async () => ({ limits: 'x' }), readCache: async () => { throw new Error('x'); }, now: () => now });
  assert.equal(await m2.maybeRefresh('c1'), null);
  assert.equal(m2.line('c1'), '');
});

test('refreshMin 为 0：整个关掉，不取数、不带那一行', async () => {
  let n = 0;
  const m = new U.UsageMeter({ cfg: { refreshMin: 0 }, state: memState(), fetchLive: async () => { n++; return null; } });
  assert.equal(m.enabled, false);
  assert.equal(m.line('c1'), '');
  assert.equal(m.maybeRefresh('c1'), null);
  await sleep(20);
  assert.equal(n, 0);
  assert.equal(U.usageEnabled({ usage: { refreshMin: 0 } }), false);
  assert.equal(U.usageEnabled({}), true);
});

// ---- 提醒 ----

test('阈值提醒：跨过 75 / 90 各提醒一次，同一重置周期不重复（跨重启也不重复），新周期重新算', () => {
  let now = NOW;
  const state = memState();
  const mk = () => new U.UsageMeter({ cfg: { refreshMin: 5, alertAt: [90, 75], timeZone: TZ }, state, now: () => now });
  let m = mk();
  const week1 = '2026-12-19T17:59:59.8Z';
  assert.deepEqual(m.checkAlerts(snapOf([['weekly_all', 60, week1]])), []);
  assert.deepEqual(m.checkAlerts(snapOf([['weekly_all', 95, '2026-12-12T18:00:00Z']])), [], '上个周期的旧数据不提醒');
  const a1 = m.checkAlerts(snapOf([['weekly_all', 76, week1], ['weekly_scoped', 50, week1, 'Fable']]));
  assert.deepEqual(a1, ['⚠️ Claude 额度提醒：全部模型已用 76%，超过 75%，12-20 02:00 重置。\n额外用量没有开启：用完就要等重置。']);
  // 服务器给的重置时间浮动到整点之后，仍算同一周期
  assert.deepEqual(m.checkAlerts(snapOf([['weekly_all', 80, '2026-12-19T18:00:00.49Z']])), []);
  m = mk(); // 「重启」：记录在 state 里
  assert.deepEqual(m.checkAlerts(snapOf([['weekly_all', 85, week1]])), []);
  const a2 = m.checkAlerts(snapOf([['weekly_all', 91, week1], ['weekly_scoped', 95, week1, 'Fable']]));
  assert.equal(a2.length, 1, '一次刷新的提醒合成一条');
  assert.match(a2[0], /全部模型已用 91%，超过 90%.*；Fable 已用 95%，超过 90%/);
  assert.deepEqual(m.checkAlerts(snapOf([['weekly_all', 99, week1], ['weekly_scoped', 99, week1, 'Fable']])), []);
  // 下一周
  now += 7 * 86400_000;
  assert.equal(m.checkAlerts(snapOf([['weekly_all', 77, '2026-12-26T18:00:00Z']])).length, 1);
  assert.deepEqual(m.takeAlerts().length, 3);
  assert.deepEqual(m.takeAlerts(), []);
  // 关掉提醒
  const off = new U.UsageMeter({ cfg: { alertAt: [] }, state: memState(), now: () => now });
  assert.deepEqual(off.checkAlerts(snapOf([['weekly_all', 99, week1]])), []);
});

// ---- 撞限 ----

test('撞限说明：类型、重置时间（秒或毫秒或 ISO）、字段缺失', () => {
  assert.equal(U.describeRateLimit({ status: 'rejected', rateLimitType: 'seven_day', resetsAt: RESET_SEC }, TZ), '撞到了 Claude 的周（全部模型）额度上限，12-20 02:00 重置');
  assert.equal(U.describeRateLimit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: RESET_SEC * 1000 }, TZ), '撞到了 Claude 的5 小时额度上限，12-20 02:00 重置');
  assert.equal(U.describeRateLimit({ status: 'rejected', errorCode: 'credits_required', resetsAt: '2026-12-19T18:00:00Z' }, TZ), '撞到了 Claude 的用量额度上限（订阅包含的用量已用完），12-20 02:00 重置');
  assert.equal(U.describeRateLimit({ status: 'rejected' }, TZ), '撞到了 Claude 的用量额度上限，重置时间未知');
  assert.equal(U.describeRateLimit(null), '');
  assert.equal(U.rateLimitHit({ status: 'allowed_warning' }), false);
  assert.equal(U.rateLimitHit({ status: 'rejected' }), true);
  assert.equal(U.rateLimitHit('rejected'), false);
});

test('router 的 claude 撞限：失败信息里带上是哪种额度、何时重置；没撞限照常', async () => {
  new U.UsageMeter({ cfg: { timeZone: TZ }, state: memState() }); // 设定显示时区
  setMode('ratelimit');
  await assert.rejects(runClaudeStream([], 'hi', { timeoutSec: 10 }), (e) => {
    assert.match(e.message, /You've hit your limit（撞到了 Claude 的周（全部模型）额度上限，12-20 02:00 重置）/);
    return true;
  });
  setMode('ok');
  const r = await runClaudeStream([], 'hi', { timeoutSec: 10 });
  assert.equal(r.text, '<reply>好</reply>');
});

test('任务撞限：结果前面说明是哪种额度、何时重置（router 转述时能看到）；没撞限的结果不变', async () => {
  const { Workers } = await import('../src/workers.mjs');
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const done = [];
  const workers = new Workers({ worker: {
    workspaceRoot: ws, defaultCwd: ws, worktreeRoot: path.join(tmp, 'wts'), defaultEngine: 'claude', maxConcurrent: 6, maxPerProject: 3,
    timeoutMin: 5, approvalTimeoutMin: 1, resultMaxChars: 6000, claudeArgs: [], codexArgs: [], progressMin: [],
  } }, memState(), (t, r) => done.push({ t, r }), () => {}, () => {}, () => {});
  setMode('ratelimit');
  const t1 = workers.start({ chatId: 'c1', cwd: ws, title: '撞限', mode: 'read', prompt: 'x' });
  await until(() => done.length === 1, 10_000);
  assert.equal(t1.status, 'failed');
  assert.match(done[0].r, /^\[撞到了 Claude 的周（全部模型）额度上限，12-20 02:00 重置\]\nYou've hit your limit/);
  setMode('ok');
  const t2 = workers.start({ chatId: 'c1', cwd: ws, title: '正常', mode: 'read', prompt: 'y' });
  await until(() => done.length === 2, 10_000);
  assert.equal(t2.status, 'done');
  assert.equal(done[1].r, '<reply>好</reply>');
});

// ---- router 接线 ----

function makeRouter({ fetchLive, data = {}, now = () => NOW } = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.feishu.allowedOpenIds = ['owner'];
  cfg.worker.workspaceRoot = tmp;
  cfg.router.ackAfterSec = 999;
  const state = memState({ bindings: { c1: tmp }, ...data });
  const workers = { recent: () => [], pendingApprovals: () => [], lookupsRunning: () => [], queueAhead: () => 0 };
  const sent = [];
  const send = async (chatId, text, opts = {}) => { sent.push({ chatId, text, ...opts }); return `m${sent.length}`; };
  const router = new Router(cfg, state, workers, send);
  router.usage = new U.UsageMeter({ cfg: { ...cfg.usage, timeZone: TZ }, state, fetchLive, readCache: async () => null, now, log: () => {} });
  const asked = [];
  router.ask = async (chatId, input) => { asked.push(input); return '<reply>好的</reply>'; };
  return { router, state, sent, asked };
}

test('router：每轮输入带【周额度】；取数卡住也不拖慢这一轮；咨询群里不带', async () => {
  const { calls, fetchLive } = controlled();
  const { router, sent, asked } = makeRouter({
    fetchLive,
    data: { consults: { g2: { approved: true } }, usage: { snap: { ...snapOf([['weekly_all', 27, '2026-12-19T18:00:00Z'], ['weekly_scoped', 49, '2026-12-19T18:00:00Z', 'Fable']]), fetchedAt: NOW - 20 * 60_000 } } },
  });
  const t0 = Date.now();
  await router.turn('c1', '[用户消息]\n额度还剩多少');
  assert.ok(Date.now() - t0 < 1000, '取数没有完成，这一轮照样结束');
  assert.match(asked[0], /\n\n【周额度】全部模型已用 27%，Fable 已用 49%，12-20 02:00 重置；额外用量未开启（20 分钟前的数据）\n/);
  assert.equal(sent.at(-1).text, '好的');
  await until(() => calls.length === 1);
  await router.turn('c1', '[用户消息]\n再说一次');
  await sleep(20);
  assert.equal(calls.length, 1, '刷新还在跑：不再起第二个');
  assert.doesNotMatch(router.statusBlock('g2'), /周额度/);
  // 系统提示词里有按这一行回答的说明
  const spec = await router.launchSpec('c1');
  const sys = fs.readFileSync(spec.args[spec.args.indexOf('--system-prompt-file') + 1], 'utf8');
  assert.match(sys, /用户问额度、还能用多少时按这一行回答，并说明数据有多旧；这一行缺失时照实说现在读不到额度/);
  calls[0].resolve(null);
});

test('router：取到新数据跨过阈值时在触发的群里 @ owner 提醒一次；咨询群里攒着、到干活群再发；发送失败放回去', async () => {
  let pct = 80;
  let now = NOW;
  const fetchLive = async () => ({ ...snapOf([['weekly_all', pct, '2026-12-19T18:00:00Z']]), fetchedAt: now });
  const { router, state, sent } = makeRouter({ fetchLive, now: () => now, data: { consults: { g2: { approved: true } } } });
  router.statusBlock('c1');
  await until(() => sent.length === 1);
  assert.equal(sent[0].chatId, 'c1');
  assert.equal(sent[0].mention, 'owner');
  assert.match(sent[0].text, /^⚠️ Claude 额度提醒：全部模型已用 80%，超过 75%，12-20 02:00 重置。/);
  // 同一周期再取：不再提醒
  now += 6 * 60_000;
  router.statusBlock('c1');
  await until(() => !router.usage.refreshing);
  await sleep(20);
  assert.equal(sent.length, 1);
  // 提醒产生时只有咨询群在用：不在咨询群发，下次干活群的一轮再发
  pct = 92;
  state.data.usage.pending = ['⚠️ Claude 额度提醒：攒着的'];
  router.statusBlock('g2');
  await sleep(20);
  assert.equal(sent.length, 1);
  // 发送失败：放回去，下一次再发
  const okSend = router.send;
  router.send = async () => { throw new Error('飞书挂了'); };
  router.statusBlock('c1');
  await until(() => !router.usage.refreshing);
  await sleep(20);
  assert.ok(state.data.usage.pending.length >= 1, '发送失败的提醒还在');
  router.send = okSend;
  router.statusBlock('c1');
  await until(() => sent.length === 2);
  assert.match(sent[1].text, /攒着的/);
  assert.equal(state.data.usage.pending.length, 0);
});
