// owner 的有条件授权：「你核实一下，没问题就关掉」。router 在他说话的那一轮用 <grant> 记下来，核实结果回来的那一轮凭它执行，不用他再回一句。
// 授权来自他的原话，不来自 router：引用的话必须逐字出现在他这一轮亲口说的话里，那一句里要有这个动作、没有否定或疑问。
// 绑定一个任务（或一条确认请求）和一个动作；用一次就失效，过期、他改口、任务被别的事续接之后也失效。记录留在 state.data.grants。
import { isGone } from './close.mjs';

export const GRANT_HOURS = 24;
const KEEP = 200;
export const GRANT_NAMES = { close: '关闭', merge: '合并', push: '合并并推送', allow: '同意确认请求' };

const PUSH = '推送|推上|推到|推过去|推一下|推了|推掉|就推(?![测断荐迟理动进销导])|上线|push';
const MERGE = '(?<![组综结整融混配集])合(?![适同作理计规格成])|merge';
const WORDS = {
  close: '(?<![开相有无机海攻])关(?![注于系键联心卡机])|了结|结掉|close',
  merge: MERGE,
  push: PUSH,
  allow: '同意|放行|批准|允许|可以|就通过|让它|就[做办行]|allow|approve|\\bok\\b',
};
/** 确认请求要做的事本身是这几类时，owner 说「没问题就推」也算同意它。 */
const KINDS = [PUSH, MERGE, '发布|部署|deploy|release', '删|清理|delete'];
const SOFT = "不|没让|没说|don'?t|do not|never"; // 紧挨着动作才算否定
const HARD = '别|不要|不许|不能|不准|禁止|先不|勿'; // 隔几个字也算
/** 要先经过他：「等我确认后再关」「关之前先问我」。 */
const ME = /等我|问我|问一下我|告诉我|跟我说|和我说|通知我|我(?:来|自己|看|确认|同意|点头)/;
const BEFORE = /^.{0,4}(?:之前|以前|前(?!端|台|面))/;
/** 有条件地交代去做的语气：只是提到这个动作（「合并到哪一步了」）不算。 */
const IF = /就|直接|的话|没问题|没有问题|没事|无误|属实|正常|可以|[完后]|\bif\b|\bthen\b|\bonce\b/i;
const ASK = /吗|已经|哪|多少|为什么|怎么|是否|要不要|能不能|可不可以|可否|行不行|好不好|该不该/;
/** 收回之前说的。 */
const BACK = /收回|撤回|作废|算了|当我没说|不做了|不弄了|不要了|取消|放弃|停掉/;

const bare = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
/** 按标点分句，留着后面那个标点（问号要看）。「不用问我直接关」不是不要关，先去掉这类话。 */
const clauses = (s) => [...String(s || '').matchAll(/([^，。；！？\n,.;!?]+)([，。；！？\n,.;!?]?)/g)]
  .map((m) => ({ text: m[1].replace(/(?:不用|不必|不需要|不要|别)再?(?:来)?(?:问|找|等)我?了?/g, ''), end: m[2], key: bare(m[1]) })).filter((c) => c.key);

/** 这一句是不是在说要做这个动作：yes / no（否定，或要先经过他）/ ''（没提，或只是在问）。 */
function says(c, words) {
  const at = new RegExp(words, 'i').exec(c.text);
  if (!at || ASK.test(c.text) || /[?？]/.test(c.end)) return '';
  const [pre, post] = [c.text.slice(0, at.index), c.text.slice(at.index)];
  return new RegExp(`(?:${SOFT}).{0,3}$|(?:${HARD}).{0,8}$`, 'i').test(pre) || ME.test(pre) || BEFORE.test(post) || /^.{0,2}不(?:行|可以|得)/.test(post) ? 'no' : 'yes';
}

/** 引用的话能不能证明他授权了这个动作。返回不能的原因，能就返回 ''。about：确认请求要做的事（action=allow 时）。 */
export function quoteProblem(quote, said, action, about = '') {
  const words = [WORDS[action], ...(action === 'allow' ? KINDS.filter((k) => new RegExp(k, 'i').test(about)) : [])].join('|');
  const q = bare(quote);
  if (q.length < 4) return '引用的原话太短';
  const list = clauses(said);
  const from = list.map((c) => c.key).join('').indexOf(q);
  if (from < 0) return '引用的话不是 owner 这一轮的原话';
  // 他整条消息里有一句不让做、要先经过他，或者收回，就不算授权（引用可能只截了前半句）
  if (list.some((c) => says(c, words) === 'no')) return `原话里有不要${GRANT_NAMES[action]}、或要先经过他的意思`;
  if (list.some((c) => BACK.test(c.text))) return '原话里有收回的意思';
  // 引用碰到的每一句都按他说的整句看
  let pos = 0;
  const hit = list.filter((c) => { const start = pos; pos += c.key.length; return start < from + q.length && pos > from; });
  const verdicts = hit.map((c) => says(c, words));
  if (!verdicts.includes('yes')) return `原话里没有说要${GRANT_NAMES[action]}`;
  // 条件要说在动作前面：「合并没问题就关掉」是授权关闭，不是授权合并
  const asked = hit.some((c, i) => verdicts[i] === 'yes' && (/\b(?:if|once)\b/i.test(c.text)
    || IF.test([...hit.slice(0, i).map((x) => x.text), c.text.slice(0, c.text.search(new RegExp(words, 'i')))].join('，'))));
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
  const why = quoteProblem(quote, ctx.userText, action, approval?.text);
  if (why) return { why };
  // 原话点名了任务号 / 请求号的，只能记到他点名的那个上
  const named = (id) => new RegExp(`(?<![\\w-])${id.replace(/[^\w-]/g, '\\$&')}(?![\\w-])`, 'i').test(quote);
  const ids = Object.values(state.data.tasks).filter((o) => o.chatId === chatId && named(o.id));
  if (ids.length && !ids.some((o) => anchorOf(state, o.id) === anchorOf(state, task))) return { why: `原话说的是 ${ids.map((o) => o.id).join('、')}` };
  if (req && /(?<![\w-])r\d+(?![\w-])/i.test(quote) && !named(req)) return { why: '原话说的是别的确认请求' };
  const list = all(state);
  // 一句话没点名、也没说「都」，只能记到一个任务上
  if (!ids.length && !/都|全|几个|这些|两|三|分别|各|\ball\b|\bboth\b/i.test(ctx.userText)
    && list.some((g) => live(g, now) && g.cause && g.cause === ctx.msgId && anchorOf(state, g.task) !== anchorOf(state, task))) return { why: '这句话已经记到另一个任务上了' };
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

/** owner 改口（「先别关」「等我看过再说」「算了」「取消」）：相关的授权作废。在话题里说的只作废那个任务的。返回作废的几条。 */
export function revokeBySaying(state, chatId, ctx, now = Date.now()) {
  const said = clauses(ctx.userText);
  return all(state).filter((g) => live(g, now) && g.chatId === chatId && (!ctx.taskId || anchorOf(state, ctx.taskId) === anchorOf(state, g.task))
    && said.some((c) => BACK.test(c.text) || says(c, g.action === 'push' ? `${PUSH}|${MERGE}` : WORDS[g.action]) === 'no')).map((g) => Object.assign(g, { void: 'owner 改口' }));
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
    const thread = Object.values(state.data.tasks).filter((t) => anchorOf(state, t.id) === anchorOf(state, g.task));
    if (thread.some((t) => (t.status === 'cancelled' || t.closedBy === 'user') && (t.closedAt || t.endedAt || now) >= g.at)) return false; // 授权之后他取消了，或自己关掉了
    return !thread.some((t) => t.resumeOf && (t.queuedAt || t.startedAt || 0) > g.at && t.cause !== g.cause);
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
