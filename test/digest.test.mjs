import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDigest, shouldPost, digestBlock, hasNumberedList } from '../src/digest.mjs';
import { DIGEST_PROMPT, digestAsk, parseDigest } from '../src/observer.mjs';

const now = 1_000_000_000;
const T = (id, status, extra = {}) => ({ id, title: `标题${id}`, status, startedAt: now - 600_000, endedAt: status === 'running' ? undefined : now - 60_000, ...extra });

test('counts running, waiting and recently finished', () => {
  const d = buildDigest({
    now, since: now - 300_000,
    tasks: [T('a', 'running'), T('b', 'running'), T('c', 'done', { waiting: '是否合并分支' }), T('d', 'failed'), T('old', 'done', { endedAt: now - 900_000, closedAt: now - 800_000 })],
    linkOf: (id) => (id === 'c' ? 'https://x/c' : ''),
    approvals: [{ taskId: 'a', asked: true, text: 'Bash: git push' }, { taskId: 'b', asked: false, text: 'Bash: ls' }],
  });
  assert.deepEqual([d.running, d.waiting, d.finished], [2, 2, 2]);
  assert.match(d.text, /进行中 2 · 等你回复 2 · 待关闭 1 · 最近完成 2/);
  assert.match(d.text, /a {2}标题a：要执行 Bash: git push/);
  assert.match(d.text, /c {2}标题c：是否合并分支/);
  assert.match(d.text, /✗ 失败 {2}d/);
  assert.doesNotMatch(d.text, /old/);
  assert.doesNotMatch(d.text, /Bash: ls/);
  assert.ok(d.rows.some((r) => r.some((x) => x.text === 'c' && x.href === 'https://x/c')));
  assert.ok(d.rows.every((r) => r.every((x) => x.text !== 'a' || !x.href)));
});

test('等你回复的事项按 1. 2. 3. 编号，每项一句建议（观察员给的，没有时兜底）；待关闭太久要提醒的也编进去', () => {
  const tasks = [T('a', 'running'), T('c', 'done', { waiting: '是否合并分支' }), T('s', 'done', { endedAt: now - 25 * 3600_000 })];
  const approvals = [{ taskId: 'a', req: 'r7', asked: true, text: 'Bash: git push' }];
  const base = { now, tasks, approvals, remindAfterMs: 24 * 3600_000 };
  const d = buildDigest(base);
  assert.deepEqual(d.items.map((w) => [w.n, w.id, w.req]), [[1, 'a', 'r7'], [2, 'c', undefined], [3, 's', undefined]]);
  assert.equal(d.waiting, 2); // 计数不含提醒项
  assert.match(d.text, /等你回复（按编号答复即可，比如「1 同意 2 按建议」；点任务号进话题）\n1\. a {2}标题a：\[r7\] 要执行 Bash: git push\n {4}建议：进话题看详情再定\n2\. c {2}标题c：是否合并分支\n/);
  assert.match(d.text, /\n3\. s {2}标题s：结束超过 24 小时还没关闭\n/);
  assert.equal(buildDigest({ ...base, now: now + 5 * 60_000 }).items[2].key, d.items[2].key); // 过几分钟重新生成，key 不变（建议还对得上）
  const d2 = buildDigest({ ...base, suggest: { [d.items[0].key]: '同意，按规则上线', [d.items[1].key]: '合并' } });
  assert.match(d2.text, /1\. a {2}标题a：\[r7\] 要执行 Bash: git push\n {4}建议：同意，按规则上线\n2\. c {2}标题c：是否合并分支\n {4}建议：合并\n/);
  assert.equal(d2.hash, d.hash); // 建议不影响要不要再发
  // 提醒过之后不再编进去
  tasks[2].closeRemindedAt = now;
  assert.deepEqual(buildDigest(base).items.map((w) => w.id), ['a', 'c']);
});

test('digestBlock：附给 router 的最近一次概况编号；没有编号、太旧时不附', () => {
  const items = [{ n: 1, id: 'a', req: 'r7', what: '要执行 git push', suggest: '同意' }];
  assert.equal(digestBlock(undefined, { now }), '');
  assert.equal(digestBlock({ posted: now - 60_000, items: [] }, { now }), '');
  assert.equal(digestBlock({ posted: now - 25 * 3600_000, items }, { now }), '');
  const b = digestBlock({ posted: now - 5 * 60_000, items, listAt: now - 9 * 60_000 }, { now });
  assert.match(b, /^\n\n【最近一次任务概况的编号】（5 分钟前由系统发在主聊天流里；已经答复/);
  assert.match(b, /\n1\. a 请求 r7：要执行 git push；建议：同意$/);
  const after = digestBlock({ posted: now - 5 * 60_000, items, listAt: now - 60_000 }, { now });
  assert.match(after, /之后主聊天流里又发过别的编号清单/);
  assert.equal(hasNumberedList('好。\n很长的说明……\n待你决定：\n1. 合并 b（建议合并）'), true);
  assert.equal(hasNumberedList('等 1 分钟'), false);
});

test('观察员：输入列出编号事项，输出解析出开头那句话和各项建议', () => {
  const items = [{ n: 1, id: 'a', req: 'r7', title: '标题a', what: '要执行 git push', key: 'a|r7|要执行 git push' }, { n: 2, id: 'c', title: '标题c', what: '是否合并', key: 'c||是否合并' }];
  assert.equal(digestAsk([]), '');
  assert.equal(digestAsk(items), '\n\n【等你回复的事项】\n1. a 请求 r7「标题a」：要执行 git push\n2. c「标题c」：是否合并');
  assert.deepEqual(parseDigest('<post>有两件事等你</post>\n<s n="1">同意，按规则上线</s>\n<s n="2"> 合并 </s>\n<s n="9">多的</s>', items),
    { lead: '有两件事等你', suggest: { 'a|r7|要执行 git push': '同意，按规则上线', 'c||是否合并': '合并' } });
  assert.deepEqual(parseDigest('<skip/>', items), { lead: null, suggest: {} });
  assert.match(DIGEST_PROMPT, /<s n="编号">建议<\/s>/);
  assert.match(DIGEST_PROMPT, /【这次必须发】/);
});

test('empty', () => {
  assert.match(buildDigest({ tasks: [], now }).text, /现在没有任务/);
});

test('shouldPost', () => {
  const opt = { now, everyMin: 15 };
  const d = (running, waiting, finished, hash = 'h') => ({ running, waiting, finished, hash });
  assert.equal(shouldPost(d(2, 0, 0), undefined, opt), true, '两个在跑，从没发过');
  assert.equal(shouldPost(d(1, 0, 0), undefined, opt), false, '只有一件事不发');
  assert.equal(shouldPost(d(2, 0, 0), { hash: 'h', at: 0, running: 2 }, opt), false, '没变化不发');
  assert.equal(shouldPost(d(1, 1, 1, 'h2'), { hash: 'h', at: now - 60_000, running: 2 }, opt), false, '离上次太近');
  assert.equal(shouldPost(d(1, 1, 1, 'h2'), { hash: 'h', at: now - 16 * 60_000, running: 2 }, opt), true);
  assert.equal(shouldPost(d(0, 0, 3, 'h3'), { hash: 'h', at: now - 60_000, running: 2 }, opt), true, '一批任务全部结束，立即收尾');
  assert.equal(shouldPost(d(0, 0, 1, 'h3'), { hash: 'h', at: now - 60_000, running: 1 }, opt), false, '单个任务结束，话题里已经说了');
  assert.equal(shouldPost(d(2, 0, 0), undefined, { now, everyMin: 0 }), false, '关闭');
});
