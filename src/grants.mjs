// owner 的有条件授权：「你核实一下，没问题就关掉」。router 在他说话的那一轮用 <grant> 记下来，核实结果回来的那一轮凭它执行，不用他再回一句。
// 授权来自他的原话，不来自 router：引用的话必须逐字出现在他这一轮亲口说的话里，那一句里要有这个动作、没有否定或疑问。
// 绑定一个任务（或一条确认请求）和一个动作；用一次就失效，过期、他改口、任务被别的事续接之后也失效。记录留在 state.data.grants。
import { isGone } from './close.mjs';

export const GRANT_HOURS = 24;
const KEEP = 200;
export const GRANT_NAMES = { close: '关闭', merge: '合并', push: '合并并推送', allow: '同意确认请求' };

const PUSH = '推送|推上|推到|推过去|推一下|推了|推掉|上线|push';
const MERGE = '(?<![组综结整融混配集])合(?![适同作理计规格成])|merge';
const WORDS = {
  close: '(?<![开相有无机海攻])关(?![注于系键联心卡机])|了结|结掉|close',
  merge: MERGE,
  push: PUSH,
  allow: `同意|放行|批准|允许|可以|通过|执行|就[做办发删改跑]|发布|部署|${PUSH}|${MERGE}|allow|approve|\\bok\\b`,
};
const NOT = "别|不|勿|没让|没说|禁止|don'?t|do not|never";
/** 有条件地交代去做的语气：只是提到这个动作（「合并到哪一步了」）不算。 */
const IF = /就|直接|的话|没问题|没有问题|没事|无误|属实|正常|可以|[完后]|\bif\b|\bthen\b|\bonce\b/i;
const ASK = /吗|已经|哪|多少|为什么|怎么|是否|要不要|能不能|可不可以|可否|行不行|好不好|该不该/;

const bare = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
/** 按标点分句，留着后面那个标点（问号要看）。 */
const clauses = (s) => [...String(s || '').matchAll(/([^，。；！？\n,.;!?]+)([，。；！？\n,.;!?]?)/g)].map((m) => ({ text: m[1], end: m[2], key: bare(m[1]) })).filter((c) => c.key);

const trim = (s) => s.replace(/(?:不用|不必|不需要|别)再?(?:来)?(?:问|找|等)我?了?/g, ''); // 「不用问我直接关」不是不要关
/** 这一句是不是在说要做这个动作：yes / no（否定）/ ''（没提，或只是在问）。 */
function says(c, action) {
  const text = trim(c.text);
  const at = new RegExp(WORDS[action], 'i').exec(text);
  if (!at || ASK.test(text) || /[?？]/.test(c.end)) return '';
  return new RegExp(`(?:${NOT}).{0,3}$`, 'i').test(text.slice(0, at.index)) || /^.{0,2}不(?:行|可以|得)/.test(text.slice(at.index)) ? 'no' : 'yes';
}

/** 引用的话能不能证明他授权了这个动作。返回不能的原因，能就返回 ''。 */
export function quoteProblem(quote, said, action) {
  const q = bare(quote);
  if (q.length < 4) return '引用的原话太短';
  const list = clauses(said);
  const from = list.map((c) => c.key).join('').indexOf(q);
  if (from < 0) return '引用的话不是 owner 这一轮的原话';
  // 引用碰到的每一句都按他说的整句看，不能只截后半句把「先别」漏掉
  let pos = 0;
  const hit = list.filter((c) => { const start = pos; pos += c.key.length; return start < from + q.length && pos > from; });
  const verdicts = hit.map((c) => says(c, action));
  if (verdicts.includes('no')) return `原话是不要${GRANT_NAMES[action]}`;
  if (!verdicts.includes('yes')) return `原话里没有说要${GRANT_NAMES[action]}`;
  // 条件要说在动作前面：「合并没问题就关掉」是授权关闭，不是授权合并
  const word = new RegExp(WORDS[action], 'i');
  const asked = hit.some((c, i) => verdicts[i] === 'yes' && (/\b(?:if|once)\b/i.test(c.text)
    || IF.test(hit.slice(0, i).map((x) => x.text).join('，') + '，' + trim(c.text).slice(0, trim(c.text).search(word)))));
  return asked ? '' : '原话不是在交代核实后去做';
}

const all = (state) => (state.data.grants ||= []);
const live = (g, now) => !g.usedAt && !g.void && now < g.expires;
const anchorOf = (state, id) => state.data.tasks[id]?.anchor || id;

/**
 * 记一条授权。调用方保证这一轮是 owner / 副 owner 在干活群里亲口说话（不是表情、转交、提问人、咨询群）。
 * 返回 { grant } 或 { why }。
 */
export function addGrant(state, { action, task, req, quote }, { chatId, ctx, approval, now = Date.now() }) {
  if (!WORDS[action]) return { why: `不认识的动作 ${action || '（没写）'}` };
  if (action === 'allow') {
    if (!approval || approval.chatId !== chatId) return { why: `找不到确认请求 ${req || '（没写）'}` };
    task = approval.taskId;
  }
  const t = state.data.tasks[task];
  if (!t || t.chatId !== chatId) return { why: `找不到任务 ${task || '（没写）'}` };
  if (isGone(t) && t.closedBy !== 'resumed') return { why: '这个任务已经关闭' };
  if (ctx.taskId && anchorOf(state, ctx.taskId) !== anchorOf(state, task)) return { why: `owner 这句话是对任务 ${ctx.taskId} 说的` };
  const why = quoteProblem(quote, ctx.userText, action);
  if (why) return { why };
  // 原话点名了任务号 / 请求号的，只能记到他点名的那个上
  const named = (id) => new RegExp(`(?<![\\w-])${id.replace(/[^\w-]/g, '\\$&')}(?![\\w-])`, 'i').test(quote);
  const ids = Object.values(state.data.tasks).filter((o) => o.chatId === chatId && named(o.id));
  if (ids.length && !ids.some((o) => anchorOf(state, o.id) === anchorOf(state, task))) return { why: `原话说的是 ${ids.map((o) => o.id).join('、')}` };
  if (req && /(?<![\w-])r\d+(?![\w-])/i.test(quote) && !named(req)) return { why: '原话说的是别的确认请求' };
  const list = all(state);
  for (const g of list) if (live(g, now) && g.task === task && g.action === action && g.req === req) g.void = '被新的授权代替';
  const grant = {
    id: `g${state.data.grantSeq = (state.data.grantSeq || 0) + 1}`, chatId, task, action, ...(action === 'allow' && { req }),
    quote: String(quote).replace(/\s+/g, ' ').trim().slice(0, 200), by: ctx.senderId || '', cause: ctx.msgId || '', at: now, expires: now + GRANT_HOURS * 3600_000,
    ...(t.waiting && { waiting: t.waiting }), // 授权时就在等他决定的事：这句话已经答复了它；之后新出现的不算
  };
  list.push(grant);
  if (list.length > KEEP) list.splice(0, list.length - KEEP);
  return { grant };
}

/** owner 改口（「先别关」）：相关的授权作废。在话题里说的只作废那个任务的。返回作废的几条。 */
export function revokeBySaying(state, chatId, ctx, now = Date.now()) {
  const said = clauses(ctx.userText);
  return all(state).filter((g) => live(g, now) && g.chatId === chatId && (!ctx.taskId || anchorOf(state, ctx.taskId) === anchorOf(state, g.task))
    && said.some((c) => says(c, g.action) === 'no')).map((g) => Object.assign(g, { void: 'owner 改口' }));
}

/**
 * 这一轮能不能凭授权对 task（或 req）做 action。只认后台结果回来的轮次，而且要是同一件事：
 * 由 owner 说那句话的消息引出来的，或者本来就是这个任务自己的事件。
 */
export function findGrant(state, { action, task, req }, { chatId, ctx, now = Date.now() }) {
  if (!['lookup', 'merge', 'done'].includes(ctx.kind) || ctx.guest) return null;
  return all(state).find((g) => {
    if (!live(g, now) || g.chatId !== chatId || g.action !== action) return false;
    if (action === 'allow' ? g.req !== req : anchorOf(state, g.task) !== anchorOf(state, task)) return false;
    const same = Boolean(g.cause) && g.cause === ctx.cause;
    if (!same && !(ctx.taskId && anchorOf(state, ctx.taskId) === anchorOf(state, g.task))) return false;
    // 授权之后任务又因为别的事接着做了：他说的是当时那个样子，不算数
    return !Object.values(state.data.tasks).some((t) => t.resumeOf && anchorOf(state, t.id) === anchorOf(state, g.task) && (t.queuedAt || t.startedAt || 0) > g.at && t.cause !== g.cause);
  }) || null;
}

export function useGrant(state, g, basis = '', now = Date.now()) {
  Object.assign(g, { usedAt: now, ...(basis && { basis: String(basis).slice(0, 300) }) });
}

/** 附在 router 每轮输入里：现在有哪些还有效的授权。 */
export function grantsBlock(state, chatId, now = Date.now()) {
  const list = all(state).filter((g) => live(g, now) && g.chatId === chatId);
  return list.length ? `\n\n【owner 已给的有条件授权】（核实通过就直接执行，不再问他；核实出问题就不执行，把问题告诉他。各用一次）\n${list.map((g) => `- ${g.task}${g.req ? ` 请求 ${g.req}` : ''}：${GRANT_NAMES[g.action]}，原话「${g.quote}」，还有 ${Math.max(1, Math.round((g.expires - now) / 3600_000))} 小时有效`).join('\n')}` : '';
}
