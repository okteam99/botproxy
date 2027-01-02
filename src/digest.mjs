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
 * suggest: 观察员给「等你回复」各项写的建议，按 item.key 查（没有的写一句兜底）。
 * 返回 { text, hash, items, running, waiting, pending, finished, remind }；remind 是待关闭太久、还没提醒过的任务号；
 * items 是按 1. 2. 3. 编号的等 owner 回复的事（确认请求、等他决定的事、待关闭太久该提醒的），owner 可以直接回「1 同意 2 按建议」。
 */
export function buildDigest({ tasks, approvals = [], since = 0, now = Date.now(), linkOf = () => '', remindAfterMs = 0, queueAhead = null, suggest = {}, staleAsItems = true }) {
  const running = tasks.filter((t) => t.status === 'running');
  // 排队中：超过并发上限，等名额自动启动（queueAhead(t) = 前面还有几个，全 bot 合计；不给就不写）
  const queued = tasks.filter((t) => t.status === 'queued').sort((a, b) => (a.queuedAt || 0) - (b.queuedAt || 0));
  const active = (t) => t.status === 'running' || t.status === 'queued';
  const gone = (t) => Boolean(t) && (Boolean(t.closedAt) || t.status === 'cancelled'); // 已关闭 / 已取消：不再等谁回复
  const waiting = [];
  for (const a of approvals) {
    if (!a.asked) continue; // router 还在自己判断的不算等用户
    const t = tasks.find((x) => x.id === a.taskId);
    if (gone(t)) continue;
    waiting.push({ id: a.taskId, req: a.req, title: t?.title || '', what: `要执行 ${a.text}` });
  }
  for (const t of tasks) {
    if (t.waiting && !active(t) && !gone(t)) waiting.push({ id: t.id, title: t.title, what: t.waiting });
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
  // 编号的待回复事项：等他回复的，加上这次要提醒的待关闭太久的任务
  // （文字里不放精确时长：它是建议缓存的 key 的一部分，要在观察员返回后重新生成时保持不变）
  // staleAsItems = false（旧做法，概况交给 router）：不编号，留在「待关闭」里
  const stale = remind.filter((id) => staleAsItems && !waitingIds.has(id)).map((id) => ({
    id, title: tasks.find((x) => x.id === id).title, what: `结束超过 ${Math.round(remindAfterMs / 3600_000)} 小时还没关闭`,
  }));
  const items = [...waiting, ...stale].map((w, i) => {
    const key = `${w.id}|${w.req || ''}|${w.what}`;
    return { ...w, n: i + 1, key, suggest: suggest[key] || '' };
  });
  // 已经编进「等你回复」的待关闭太久的任务，「待关闭」里不再列一遍（计数照旧含它们，守护进程据此判断有没有事）
  const staleIds = new Set(stale.map((w) => w.id));
  const pendingShown = pending.filter((t) => !staleIds.has(t.id));

  // 每行是若干段文字，带 href 的段在飞书里是可点的链接（点任务号进它的话题）
  const idSeg = (id) => { const href = linkOf(id); return href ? { text: id, href } : { text: id }; };
  const rows = [[{ text: `进行中 ${running.length}${queued.length ? ` · 排队中 ${queued.length}` : ''} · 等你回复 ${items.length} · 待关闭 ${pendingShown.length} · 最近完成 ${finished.length}` }]];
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
  if (items.length) {
    rows.push([{ text: '' }], [{ text: '等你回复（按编号答复即可，比如「1 同意 2 按建议」；点任务号进话题）' }]);
    for (const w of items) {
      rows.push([{ text: `${w.n}. ` }, idSeg(w.id), { text: `  ${w.title}：${w.req ? `[${w.req}] ` : ''}${String(w.what).slice(0, 80)}` }]);
      rows.push([{ text: `    建议：${w.suggest || '进话题看详情再定'}` }]);
    }
  }
  if (pendingShown.length) {
    rows.push([{ text: '' }], [{ text: '待关闭（不要了可以发 /close 任务号）' }]);
    for (const t of pendingShown) rows.push([{ text: '· ' }, idSeg(t.id), { text: `  ${t.title}（${MARK[t.status] || t.status}，已结束 ${mins(now - (t.endedAt || now))}${overdue(t) ? '，一直没关' : ''}）` }]);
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
  return { title, rows, text: lines.join('\n'), hash, items, running: running.length, queued: queued.length, waiting: waiting.length, finished: finished.length, pending: pending.length, remind };
}

/**
 * 最近一次发出的概况里编号的待回复事项，附在 router 每轮输入末尾：owner 只回「1 同意 2 按建议」时它能对上是哪一项。
 * last: state.data.digests[chatId]（postDigest 存的 items、posted；listAt = bot 在主聊天流里最近一次发别的编号清单的时间）。
 * 超过 maxAgeMs 的旧概况不再附。
 */
export const hasNumberedList = (text) => /(^|\n)\s*1[.、．]\s*\S/.test(String(text || ''));
export function digestBlock(last, { now = Date.now(), maxAgeMs = 24 * 3600_000 } = {}) {
  const items = last?.items;
  if (!items?.length || !last.posted || now - last.posted > maxAgeMs) return '';
  const newer = (last.listAt || 0) > last.posted;
  return `\n\n【最近一次任务概况的编号】（${mins(now - last.posted)}前由系统发在主聊天流里${newer ? '；之后主聊天流里又发过别的编号清单' : ''}；已经答复或了结的项以【任务状态】【待确认】为准）\n`
    + items.map((w) => `${w.n}. ${w.id}${w.req ? ` 请求 ${w.req}` : ''}：${w.what}；建议：${w.suggest || '（没给）'}`).join('\n');
}

/** 完整清单最多隔这么久就要再列一遍，没变也列：免得待决的事被忘掉。 */
const FULL_LIST_MS = 4 * 3600_000;
/** router 在主聊天流里完整列出「待你决定」清单时记下来（noteList）；短的那一行只更新时间，编号沿用。 */
export function noteList(last, text, now = Date.now()) {
  const s = String(text || '');
  const at = s.lastIndexOf('待你决定');
  if (hasNumberedList(s)) {
    last.listAt = now;
    if (at >= 0 && hasNumberedList(s.slice(at))) Object.assign(last, { pendAt: now, pend: s.slice(at).trim().slice(0, 1500) });
  } else if (at >= 0 && /^待你决定（未变）/.test(s.slice(at))) last.listAt = now;
}
/** 上次完整列出的清单，附在 router 每轮输入末尾：没变就只写一行，也用来对编号。 */
export function pendingBlock(last, { now = Date.now() } = {}) {
  if (!last?.pend) return '';
  const age = now - last.pendAt;
  if (age > 24 * 3600_000) return '';
  return `\n\n【你上次完整列出的待决定清单】（${mins(age)}前发在主聊天流里；${age < FULL_LIST_MS ? '还没答复的和它一样时只写一行，编号沿用' : '已经很久，还有没答复的就完整再列一遍'}；已经答复或了结的项以【任务状态】【待确认】为准）\n${last.pend}`;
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
