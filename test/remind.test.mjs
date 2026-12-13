// 等确认：任务停下来等用户确认时，观察员不把它报成「卡住 / 跑偏」，改成按间隔提醒是哪个任务、在等哪条确认；答复后重新计时。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-wait-')));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
// 假的 claude：任务开始后说一句话，然后挂住直到被取消
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '开始查日志了' }] } }) + '\\n');
  setInterval(() => {}, 1000);
});
`, { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const root = path.join(tmp, 'ws');
fs.mkdirSync(root, { recursive: true });

const { APPROVAL_REMIND_DEFAULT, remindGapMs, dueReminders, markReminded, reminderText } = await import('../src/remind.mjs');
const { Workers } = await import('../src/workers.mjs');
const { Router, describeApproval } = await import('../src/router.mjs');
const { DEFAULT_CONFIG, ensureHome } = await import('../src/config.mjs');
ensureHome();

const MIN = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 5000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('等待超时'); await sleep(10); } };

// ---------- 提醒的间隔与计时 ----------
test('提醒间隔：缺省 5、10、20 分钟，用完按最后一个重复；配置项有缺省值；空数组或非法值 = 不提醒', () => {
  assert.deepEqual(APPROVAL_REMIND_DEFAULT, [5, 10, 20]);
  assert.deepEqual(DEFAULT_CONFIG.worker.approvalRemindMin, [5, 10, 20]);
  assert.deepEqual([0, 1, 2, 3, 9].map((n) => remindGapMs(APPROVAL_REMIND_DEFAULT, n) / MIN), [5, 10, 20, 20, 20]);
  assert.equal(remindGapMs([], 0), 0);
  assert.equal(remindGapMs(undefined, 0), 0);
  assert.equal(remindGapMs(['x', -1, 0], 0), 0);
  assert.equal(remindGapMs([2], 4), 2 * MIN);
});

test('等了 5 分钟提醒第一次，之后隔 10、20 分钟；同一任务的几条合成一条提醒', () => {
  const t0 = 1_000_000_000;
  const a = { req: 'r1', taskId: 'fix-x', chatId: 'c1', tool: 'Bash', input: { command: 'git push' }, at: t0 };
  const due = (now) => dueReminders([a], { gaps: [5, 10, 20], now });
  assert.deepEqual(due(t0 + 4 * MIN + 59_000), []);
  const first = due(t0 + 5 * MIN);
  assert.deepEqual(first.map((g) => [g.taskId, g.chatId, g.items.map((x) => x.req)]), [['fix-x', 'c1', ['r1']]]);
  markReminded(first[0].items, t0 + 5 * MIN);
  assert.equal(a.reminds, 1);
  assert.deepEqual(due(t0 + 14 * MIN), []); // 第二次要再等 10 分钟
  const second = due(t0 + 15 * MIN);
  assert.equal(second.length, 1);
  markReminded(second[0].items, t0 + 15 * MIN);
  assert.deepEqual(due(t0 + 34 * MIN), []);
  assert.equal(due(t0 + 35 * MIN).length, 1); // 之后每 20 分钟

  // 同一个任务同时有两条在等：合成一条提醒；别的任务分开
  const b = { req: 'r2', taskId: 'fix-x', chatId: 'c1', tool: 'Bash', input: { command: 'npm publish' }, at: t0 };
  const c = { req: 'r3', taskId: 'other', chatId: 'c1', tool: 'Bash', input: { command: 'rm -rf dist' }, at: t0 };
  const groups = dueReminders([{ ...a, reminds: 0 }, b, c], { now: t0 + 6 * MIN });
  assert.deepEqual(groups.map((g) => [g.taskId, g.items.map((x) => x.req)]), [['fix-x', ['r1', 'r2']], ['other', ['r3']]]);
  // 不提醒：间隔为空、请求没有发出时间
  assert.deepEqual(dueReminders([a], { gaps: [], now: t0 + 99 * MIN }), []);
  assert.deepEqual(dueReminders([{ ...a, at: 0 }], { now: t0 + 99 * MIN }), []);
});

test('答复后计时清零：答复的请求不再提醒，同一任务的下一条从它自己发出时重新计时', () => {
  const t0 = 2_000_000_000;
  const pending = new Map([['r1', { req: 'r1', taskId: 'fix-x', chatId: 'c1', at: t0 }]]);
  markReminded(dueReminders([...pending.values()], { now: t0 + 5 * MIN })[0].items, t0 + 5 * MIN);
  pending.delete('r1'); // 用户答复了
  assert.deepEqual(dueReminders([...pending.values()], { now: t0 + 60 * MIN }), []);
  pending.set('r2', { req: 'r2', taskId: 'fix-x', chatId: 'c1', at: t0 + 20 * MIN });
  assert.deepEqual(dueReminders([...pending.values()], { now: t0 + 24 * MIN }), []); // 不沿用上一条的计时
  assert.equal(dueReminders([...pending.values()], { now: t0 + 25 * MIN }).length, 1);
});

test('提醒的文字：写明哪个任务、等了多久、在等哪条确认和原因、多久后按拒绝处理', () => {
  const t0 = 3_000_000_000;
  const task = { id: 'fix-approval-noise', title: '确认判断太严' };
  const items = [{ req: 'r7', taskId: task.id, tool: 'Bash', input: { command: 'git push origin main' }, why: 'git push（推送到远端）', at: t0 }];
  const text = reminderText(task, items, { now: t0 + 7 * MIN, timeoutMin: 30, describe: describeApproval });
  assert.match(text, /^【fix-approval-noise 确认判断太严】\n/);
  assert.match(text, /等你确认，已经等了 7 分钟/);
  assert.match(text, /Bash: git push origin main/);
  assert.match(text, /要确认的原因：git push（推送到远端）/);
  assert.match(text, /再过约 23 分钟没答复会按拒绝处理/);
  assert.doesNotMatch(text, /卡住|跑偏/);
  assert.doesNotMatch(reminderText(task, items, { now: t0 + 40 * MIN, timeoutMin: 30, describe: describeApproval }), /再过约/);
});

// ---------- 观察员：等确认时不报卡住 ----------
test('任务有没答复的确认请求时：进度检查跳过，不报卡住；答复后恢复检查，新动作照常交给观察员', async () => {
  const state = { data: { tasks: {}, bindings: {}, seq: 0 }, save() {} };
  const progress = [];
  const asked = [];
  const w = new Workers({ worker: { workspaceRoot: root, defaultCwd: root, worktreeRoot: path.join(tmp, 'wts'), defaultEngine: 'claude', maxConcurrent: 6, maxPerProject: 3,
    timeoutMin: 5, approvalTimeoutMin: 1, resultMaxChars: 6000, claudeArgs: [], codexArgs: [], progressMin: [0.003], approval: { auto: true } } },
  state, () => {}, (t, a) => asked.push(a), (t, info) => progress.push(info), () => {});
  w.gate = { review: async () => ({ verdict: 'escalate', by: 'hard', reason: 'git push（推送到远端）' }) };
  const task = w.start({ chatId: 'c1', prompt: '查一下日志', title: '查日志', mode: 'read', slug: 'look-log' });
  // 一开始就停下来等确认
  const pending = w.requestApproval(task, 'Bash', { command: 'git push' });
  await until(() => asked.length === 1);
  assert.equal(w.waitingApproval(task.id), true);
  const a = w.pendingApprovals('c1')[0];
  assert.ok(a.at > 0 && Date.now() - a.at < 5000); // 记下了发出时间，提醒从这里计时
  await sleep(900); // 期间进度检查到点好几次（每 0.18 秒一次），子代理也说过话
  assert.deepEqual(progress, []);
  w.decide(a.req, true);
  assert.deepEqual(await pending, { allow: true, message: undefined });
  assert.equal(w.waitingApproval(task.id), false);
  assert.ok(Date.now() - w.answeredAt.get(task.id) < 5000);
  await until(() => progress.length >= 1);
  assert.deepEqual(progress[0].entries, ['说：开始查日志了']); // 等确认期间的新动作留到答复之后一起看
  assert.equal(progress[0].idleMin, 0);
  w.cancel(task.id, 'c1');
  await until(() => task.status !== 'running');
});

test('观察员判断期间任务停下来等确认了：它给的「卡住 / 跑偏」提醒丢掉，不进 router 的队列', async () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.feishu.allowedOpenIds = ['owner'];
  cfg.worker.workspaceRoot = root;
  const task = { id: 't1', title: '修登录', anchor: 'a1', chatId: 'c1', owner: 'owner', status: 'running', startedAt: Date.now() - 17 * MIN };
  const state = { data: { sessions: {}, tasks: { t1: task }, bindings: { c1: root }, anchors: {}, inbox: [], pendingStarts: [], lookups: {}, sent: {} }, save() {} };
  let waiting = true;
  const workers = { lookupCfg: { maxChain: 3 }, recent: () => [task], pendingApprovals: () => [], waitingApproval: (id) => waiting && id === 't1', lookupsRunning: () => [], markAsked() {}, cancel: () => false };
  const sent = [];
  const router = new Router(cfg, state, workers, async (chatId, text, opts = {}) => { sent.push({ text, ...opts }); return 'm1'; });
  const asked = [];
  router.ask = async (chatId, input) => { asked.push(input); return '<silent/>'; };
  router.runSmall = async () => '<alert>已运行 17 分钟没有新动作，可能卡住了</alert>';
  const info = { entries: [], idleMin: 17, stepCount: 3 };
  await router.progress(task, info);
  assert.deepEqual([asked.length, sent.length, task.alertedAt, router.inflight], [0, 0, undefined, 0]);
  waiting = false; // 没在等确认：照旧提醒
  await router.progress(task, info);
  await router.drain();
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^\[任务可能有问题 任务=t1「修登录」/);
});
