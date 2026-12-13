// 项目群的任务概况：进行中几个、等用户回复几个、待关闭几个、最近完成几个。
// 纯函数，由守护进程定时或按需调用；不经过 router，数字直接来自任务状态。

const mins = (ms) => {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m < 1 ? '不到 1 分钟' : m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`;
};
const MARK = { done: '✓', failed: '✗ 失败', cancelled: '⊘ 已取消', timeout: '✗ 超时', lost: '✗ 中断' };

/**
 * tasks: 这个会话的任务记录；approvals: 还没答复的确认请求（{ taskId, asked, text }）；
 * since: 上次汇报的时间，「最近完成」从它算起。
 * remindAfterMs: 待关闭超过这么久算「一直没关」（0 = 不算）。
 * 返回 { text, hash, running, waiting, pending, finished, remind }；remind 是待关闭太久、还没提醒过的任务号。
 */
export function buildDigest({ tasks, approvals = [], since = 0, now = Date.now(), linkOf = () => '', remindAfterMs = 0, queueAhead = null }) {
  const running = tasks.filter((t) => t.status === 'running');
  // 排队中：超过并发上限，等名额自动启动（queueAhead(t) = 前面还有几个，全 bot 合计；不给就不写）
  const queued = tasks.filter((t) => t.status === 'queued').sort((a, b) => (a.queuedAt || 0) - (b.queuedAt || 0));
  const active = (t) => t.status === 'running' || t.status === 'queued';
  const waiting = [];
  for (const a of approvals) {
    if (!a.asked) continue; // router 还在自己判断的不算等用户
    const t = tasks.find((x) => x.id === a.taskId);
    waiting.push({ id: a.taskId, title: t?.title || '', what: `要执行 ${a.text}` });
  }
  for (const t of tasks) {
    if (t.waiting && !active(t)) waiting.push({ id: t.id, title: t.title, what: t.waiting });
  }
  // 待关闭：跑完了但用户还没确认关闭（还有事等他回复的已经列在上面，不重复）。
  // 待关闭太久（remindAfterMs）且还没提醒过的记在 remind 里，守护进程据此提醒一次。
  const waitingIds = new Set(waiting.map((w) => w.id));
  const pending = tasks.filter((t) => !active(t) && !t.closedAt && !waitingIds.has(t.id));
  const overdue = (t) => Boolean(remindAfterMs) && now - (t.endedAt || now) >= remindAfterMs;
  const remind = tasks.filter((t) => !active(t) && !t.closedAt && overdue(t) && !t.closeRemindedAt).map((t) => t.id);
  // 同一个话题里接着做的几次（x、x-2、x-3）算一件事：只列最新的那次，话题里还有在跑（或排队）的就不算完成
  const latest = new Map();
  for (const t of tasks) latest.set(t.anchor || t.id, t);
  const finished = [...latest.values()].filter((t) => !active(t) && t.endedAt && t.endedAt > since);

  // 每行是若干段文字，带 href 的段在飞书里是可点的链接（点任务号进它的话题）
  const idSeg = (id) => { const href = linkOf(id); return href ? { text: id, href } : { text: id }; };
  const rows = [[{ text: `进行中 ${running.length}${queued.length ? ` · 排队中 ${queued.length}` : ''} · 等你回复 ${waiting.length} · 待关闭 ${pending.length} · 最近完成 ${finished.length}` }]];
  if (running.length) {
    rows.push([{ text: '' }], [{ text: '进行中' }]);
    for (const t of running) rows.push([{ text: '· ' }, idSeg(t.id), { text: `  ${t.title}（${t.model ? `${t.model}，` : ''}${mins(now - t.startedAt)}）` }]);
  }
  if (queued.length) {
    rows.push([{ text: '' }], [{ text: '排队中（超过同时运行的上限，有名额时自动开始；不要了发 /cancel 任务号）' }]);
    for (const t of queued) {
      const ahead = queueAhead ? queueAhead(t) : null;
      rows.push([{ text: '· ' }, idSeg(t.id), { text: `  ${t.title}（已排队 ${mins(now - (t.queuedAt || now))}${ahead === null ? '' : `，前面还有 ${ahead} 个`}）` }]);
    }
  }
  if (waiting.length) {
    rows.push([{ text: '' }], [{ text: '等你回复（点任务号进话题）' }]);
    for (const w of waiting) rows.push([{ text: '· ' }, idSeg(w.id), { text: `  ${w.title}：${String(w.what).slice(0, 80)}` }]);
  }
  if (pending.length) {
    rows.push([{ text: '' }], [{ text: '待关闭（在话题里回复「关闭」，或发 /close 任务号）' }]);
    for (const t of pending) rows.push([{ text: '· ' }, idSeg(t.id), { text: `  ${t.title}（${MARK[t.status] || t.status}，已结束 ${mins(now - (t.endedAt || now))}${overdue(t) ? '，一直没关' : ''}）` }]);
  }
  if (finished.length) {
    rows.push([{ text: '' }], [{ text: '最近完成' }]);
    for (const t of finished.slice(-10)) rows.push([{ text: `· ${MARK[t.status] || t.status}  ` }, idSeg(t.id), { text: `  ${t.title}` }]);
  }
  if (!running.length && !queued.length && !waiting.length && !pending.length && !finished.length) rows.push([{ text: '' }], [{ text: '现在没有任务。' }]);
  const title = '📋 任务概况';
  const lines = [title, ...rows.map((r) => r.map((x) => x.text).join(''))];

  const parts = [running.map((t) => t.id), waiting.map((w) => `${w.id}:${w.what}`), finished.map((t) => t.id), pending.map((t) => t.id), remind];
  if (queued.length) parts.push(queued.map((t) => t.id)); // 没有排队的时候和以前的 hash 一样
  const hash = JSON.stringify(parts);
  return { title, rows, text: lines.join('\n'), hash, running: running.length, queued: queued.length, waiting: waiting.length, finished: finished.length, pending: pending.length, remind };
}

/**
 * 现在该不该主动发一次概况。last: 上次发的 { hash, at, running }。
 *  - 一批任务（上次汇报时还有在跑的）全部结束：发一次收尾
 *  - 还有任务在跑或有事等用户：内容和上次不同、距上次够久、且不止一件事时发
 */
export function shouldPost(d, last, { now = Date.now(), everyMin = 15 } = {}) {
  if (!everyMin) return false;
  if (d.hash === last?.hash) return false;
  const active = d.running + (d.queued || 0) + d.waiting;
  if (active === 0) return Boolean(last?.running > 0 && d.finished >= 2);
  if (active + d.finished < 2) return false; // 只有一件事时话题里的消息已经够了
  return now - (last?.at || 0) >= everyMin * 60_000;
}
