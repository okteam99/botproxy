// 项目群的任务概况：进行中几个、等用户确认几个、最近完成几个。
// 纯函数，由守护进程定时或按需调用；不经过 router，数字直接来自任务状态。

const mins = (ms) => {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m < 1 ? '不到 1 分钟' : m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`;
};
const MARK = { done: '✓', failed: '✗ 失败', cancelled: '⊘ 已取消', timeout: '✗ 超时', lost: '✗ 中断' };

/**
 * tasks: 这个会话的任务记录；approvals: 还没答复的确认请求（{ taskId, asked, text }）；
 * since: 上次汇报的时间，「最近完成」从它算起。
 * 返回 { text, hash, running, waiting, finished }。
 */
export function buildDigest({ tasks, approvals = [], since = 0, now = Date.now() }) {
  const running = tasks.filter((t) => t.status === 'running');
  const waiting = [];
  for (const a of approvals) {
    if (!a.asked) continue; // router 还在自己判断的不算等用户
    const t = tasks.find((x) => x.id === a.taskId);
    waiting.push({ id: a.taskId, title: t?.title || '', what: `要执行 ${a.text}` });
  }
  for (const t of tasks) {
    if (t.waiting && t.status !== 'running') waiting.push({ id: t.id, title: t.title, what: t.waiting });
  }
  const finished = tasks.filter((t) => t.status !== 'running' && t.endedAt && t.endedAt > since);

  const lines = ['📋 任务概况', `进行中 ${running.length} · 等你确认 ${waiting.length} · 最近完成 ${finished.length}`];
  if (running.length) {
    lines.push('', '进行中');
    for (const t of running) lines.push(`· ${t.id}  ${t.title}（${mins(now - t.startedAt)}）`);
  }
  if (waiting.length) {
    lines.push('', '等你确认（到对应话题里回复）');
    for (const w of waiting) lines.push(`· ${w.id}  ${w.title}：${String(w.what).slice(0, 80)}`);
  }
  if (finished.length) {
    lines.push('', '最近完成');
    for (const t of finished.slice(-10)) lines.push(`· ${MARK[t.status] || t.status}  ${t.id}  ${t.title}`);
  }
  if (!running.length && !waiting.length && !finished.length) lines.push('', '现在没有任务。');

  const hash = JSON.stringify([running.map((t) => t.id), waiting.map((w) => `${w.id}:${w.what}`), finished.map((t) => t.id)]);
  return { text: lines.join('\n'), hash, running: running.length, waiting: waiting.length, finished: finished.length };
}

/**
 * 现在该不该主动发一次概况。last: 上次发的 { hash, at, running }。
 *  - 一批任务（上次汇报时还有在跑的）全部结束：发一次收尾
 *  - 还有任务在跑或有事等用户：内容和上次不同、距上次够久、且不止一件事时发
 */
export function shouldPost(d, last, { now = Date.now(), everyMin = 15 } = {}) {
  if (!everyMin) return false;
  if (d.hash === last?.hash) return false;
  const active = d.running + d.waiting;
  if (active === 0) return Boolean(last?.running > 0 && d.finished >= 2);
  if (d.running + d.waiting + d.finished < 2) return false; // 只有一件事时话题里的消息已经够了
  return now - (last?.at || 0) >= everyMin * 60_000;
}
