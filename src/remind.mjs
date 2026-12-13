// 等确认的提醒：任务停下来等用户拍板时，按间隔提醒用户是哪个任务、在等哪条确认。
// 这里只放纯函数；定时器和发消息在 daemon.mjs。等确认期间观察员不把这个任务报成「卡住」（见 workers.mjs 的进度检查）。

/** 缺省间隔（分钟）：等了 5 分钟提醒第一次，之后隔 10 分钟、20 分钟，再往后每 20 分钟一次。 */
export const APPROVAL_REMIND_DEFAULT = [5, 10, 20];

/** 第 n 次（从 0 起）提醒前要等多久（毫秒）：第一次从请求发出时算，之后从上一次提醒算；间隔用完后按最后一个重复。没有可用的间隔返回 0。 */
export function remindGapMs(gaps, n) {
  const list = (Array.isArray(gaps) ? gaps : []).map(Number).filter((x) => Number.isFinite(x) && x > 0);
  if (!list.length) return 0;
  return list[Math.min(n, list.length - 1)] * 60_000;
}

/**
 * 到点该提醒的确认请求，按任务分组：[{ taskId, chatId, items }]。
 * approvals：还没答复的确认请求 [{ req, taskId, chatId, at, reminds, remindedAt }]（at = 发给用户的时刻）。
 * 每条请求从它自己发出的时刻计时：答复了它就从列表里消失，同一个任务的下一条重新计时。
 */
export function dueReminders(approvals, { gaps = APPROVAL_REMIND_DEFAULT, now = Date.now() } = {}) {
  const groups = new Map();
  for (const a of approvals || []) {
    if (!a || !a.at) continue;
    const n = a.reminds || 0;
    const gap = remindGapMs(gaps, n);
    if (!gap || now - (n ? a.remindedAt || a.at : a.at) < gap) continue;
    const g = groups.get(a.taskId) || { taskId: a.taskId, chatId: a.chatId, items: [] };
    g.items.push(a);
    groups.set(a.taskId, g);
  }
  return [...groups.values()];
}

/** 记下这几条已经提醒过一次。 */
export function markReminded(items, now = Date.now()) {
  for (const a of items) { a.reminds = (a.reminds || 0) + 1; a.remindedAt = now; }
}

const mins = (ms) => Math.max(1, Math.round(ms / 60_000));

/**
 * 提醒的文字：哪个任务、等了多久、在等哪条确认（连同系统上报的原因），以及多久后没答复会按拒绝处理。
 * describe(a) 把一条请求写成一行（router.mjs 的 describeApproval）；timeoutMin = worker.approvalTimeoutMin。
 */
export function reminderText(task, items, { now = Date.now(), timeoutMin = 0, describe = (a) => a.tool } = {}) {
  const t = task || {};
  const first = Math.min(...items.map((a) => a.at || now));
  const lines = [`【${t.id || items[0]?.taskId || ''} ${t.title || ''}】`, `⏰ 这个任务停在这里等你确认，已经等了 ${mins(now - first)} 分钟：`];
  for (const a of items) {
    lines.push(`· ${String(describe(a)).slice(0, 200)}`);
    if (a.why) lines.push(`  （要确认的原因：${String(a.why).slice(0, 120)}）`);
  }
  const left = timeoutMin ? Math.round(timeoutMin - (now - first) / 60_000) : 0;
  lines.push(`回复这条消息说同意或拒绝，任务就接着跑${left > 0 ? `；再过约 ${left} 分钟没答复会按拒绝处理` : ''}。`);
  return lines.join('\n');
}
