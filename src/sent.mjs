/**
 * bot 发出的每条消息（主聊天流、话题里、长消息拆出来的每一条）都记在 state.data.botMsgs：
 * 用户给其中任何一条点表情时，能对回它属于哪个会话、哪个任务，以及它说了什么。
 */

// 表情的含义：明确表示同意 / 不同意的直接翻成话，其余把表情名交给 router 自己理解
export const YES = new Set(['OK', 'THUMBSUP', 'DONE', 'Yes', 'LGTM', 'JIAYI', 'CheckMark', 'Get', 'OnIt', 'MUSCLE', 'APPLAUSE', 'SALUTE']);
export const NO = new Set(['No', 'ThumbsDown', 'CrossMark', 'ERROR']);

const MAX_MSGS = 500; // 最多记多少条（旧的先丢）
const KEEP_CHARS = 240; // 每条留多少字

/** 截一段：太长时留开头和结尾（要问的事通常在结尾），中间用省略号。 */
export function excerpt(text, n = KEEP_CHARS) {
  const s = String(text ?? '').trim();
  if (s.length <= n) return s;
  const head = Math.floor(n / 3);
  return `${s.slice(0, head).trimEnd()}…${s.slice(s.length - (n - head - 1)).trimStart()}`;
}

/**
 * 记下一次发送产生的消息。parts：[{ id, text }]，按发出的先后。
 * 第一条之后的都指回第一条（head）：通知、任务起始消息拆成几条时，点在后面几条上也能对上同一个任务。
 * thread：发进了哪个话题（话题锚点）；主聊天流和引用回复没有。
 */
export function recordSent(data, chatId, parts, { thread } = {}) {
  const box = (data.botMsgs ||= {});
  const head = parts.find((p) => p?.id)?.id;
  if (!head) return;
  for (const p of parts) {
    if (!p?.id) continue;
    box[p.id] = { chat: chatId, at: Date.now(), text: excerpt(p.text), ...(p.id !== head ? { head } : {}), ...(thread ? { thread } : {}) };
  }
  const ids = Object.keys(box);
  for (const id of ids.slice(0, Math.max(0, ids.length - MAX_MSGS))) delete box[id];
}

/** 这条消息是在问某个确认请求：点在它（或它拆出来的后几条）上的表情只算对这个请求的答复。 */
export function tagSent(data, id, req) {
  const m = ((data.botMsgs ||= {})[id] ||= { at: Date.now() });
  m.reqs = [...new Set([...(m.reqs || []), req])];
}

/**
 * 表情点在哪条消息上、该交给谁。对不上任何东西时返回 null。
 * via：notice（任务的 @ 通知）/ anchor（任务起始消息）/ thread（任务话题里的消息）/ ask（咨询群「是否同意」那条）/ chat（其余 bot 发的消息）
 */
export function reactionTarget(data, msgId) {
  if (!msgId) return null;
  const msgs = data.botMsgs || {};
  const m = msgs[msgId];
  const head = m?.head || msgId;
  const base = { msgId, head, text: m?.text || '', reqs: m?.reqs || msgs[head]?.reqs || [], chatId: m?.chat || msgs[head]?.chat };
  const tasks = data.tasks || {};
  const notices = data.notices || {};
  const anchors = data.anchors || {};
  for (const id of new Set([msgId, head])) {
    if (tasks[notices[id]]) return { ...base, via: 'notice', notice: id, taskId: notices[id] };
    if (tasks[anchors[id]]) return { ...base, via: 'anchor', anchor: id, taskId: anchors[id] };
  }
  if (m?.thread && tasks[anchors[m.thread]]) return { ...base, via: 'thread', anchor: m.thread, taskId: anchors[m.thread] };
  const ask = (data.consultAsk || {})[msgId] || (data.consultAsk || {})[head];
  if (ask) return { ...base, via: 'ask', chatId: ask };
  if (base.chatId) return { ...base, via: 'chat', thread: m?.thread };
  return null;
}

/** 交给 router 的那句话：表情的含义、被点的那条消息的原文、这个表情管到哪里为止。 */
export function reactionText(emoji, target) {
  const mean = YES.has(emoji) ? '，表示同意 / 可以' : NO.has(emoji) ? '，表示不同意 / 不要' : '';
  const lines = [`（点了表情 ${emoji}${mean}）`];
  if (target?.text) lines.push(`[点在你发的这条消息上]\n${target.text}`);
  const scope = target?.reqs?.length ? `只答复这条消息问的确认请求 ${target.reqs.join('、')}` : '只答复这条消息里问的事';
  lines.push(`[这个表情${scope}；【待确认】里的其他请求不算答复，不要因为它放行或拒绝，仍要等用户答复]`);
  return lines.join('\n');
}

/**
 * 表情触发的一轮里，router 对确认请求 req 的决定算不算数：
 * 被点的消息标了它问的请求 → 只认这些；没标但属于某个任务 → 只认同一任务（同一话题）的请求；都没有 → 交给 router 按原文判断。
 */
export function reactionCovers(reaction, req, reqTaskId, tasks = {}) {
  if (reaction.reqs?.length) return reaction.reqs.includes(req);
  if (!reaction.taskId) return true;
  const anchorOf = (id) => tasks[id]?.anchor || id;
  return Boolean(reqTaskId) && anchorOf(reqTaskId) === anchorOf(reaction.taskId);
}
