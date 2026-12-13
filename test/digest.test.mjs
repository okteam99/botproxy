import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDigest, shouldPost } from '../src/digest.mjs';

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
