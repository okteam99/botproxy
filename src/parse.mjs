// 解析 router 的输出。router 没有任何工具，它只能用这三种标签表达意图：
//   <reply>给用户的话</reply>
//   <task cwd="/abs/path" engine="claude|codex" title="短标题" resume="fix-login" model="fable">交给子代理的完整指令</task>
//   <cancel id="fix-login"/>
//   <allow req="r5"/>   <deny req="r5">原因</deny>
//   <close task="fix-login"/>   <close task="fix-login" force="true"/>
//   <lookup cwd="/abs/path">交给后台查询小兵的完整指令</lookup>
//   <merge task="fix-login" push="true"/>   由系统把任务分支合并进主目录（push 可省略）
//   <grant task="fix-login" action="close">owner 的原话</grant>   记下 owner 的有条件授权（见 grants.mjs）
// 没有任何标签时，整段文字当作回复。
import { log } from './config.mjs';

/**
 * <task model="…">：模型别名（sonnet、opus、fable、haiku…）或模型 id（claude-opus-5-5、us.anthropic.…:0、opus[1m]）。
 * 不合法返回 ''（由调用方忽略）。只有字母的别名统一成小写。
 */
export function cleanModel(v) {
  const s = String(v || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,99}$/.test(s)) return '';
  return /^[A-Za-z]+$/.test(s) ? s.toLowerCase() : s;
}

/** 任务号 / 分支名用的英文短名：小写字母、数字、短横线，最长 32。 */
export function slugify(v) {
  return String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
}

// ---- 认标签 ----
// 只有顶层的标签是 router 的意图；正文里出现的标签字样（引用、示例）都只是文字，随正文原样交出去。

/** 正文是写给别人的指令。边界拿不准时连它自己也不执行，免得只交出去半截。 */
const ORDER = new Set(['task', 'lookup', 'run', 'handoff']);
/** 带正文的标签：正文到配对的结束标签为止。 */
const BODY = new Set([...ORDER, 'check', 'note', 'reply', 'dm', 'deny', 'waiting', 'remember', 'grant']);
/** 没有正文的标签。 */
const VOID = new Set(['cancel', 'allow', 'merge', 'close', 'bind', 'unbind', 'silent', 'image', 'file', 'deputy', 'rescope', 'forget', 'watch', 'unwatch', 'disband']);
/** 只是说话、不会让系统做事的标签。 */
const SAYS = new Set(['reply', 'check', 'note', 'silent']);
const known = (name) => BODY.has(name) || VOID.has(name);

/**
 * 从标签名后面（from）读到开始标签的结尾，返回 { attrs, rest, end }。引号里的 > 不算结尾，单引号、双引号都认；
 * 值里夹着没转义的引号时，后面是空白或标签结尾的那个才算收尾。根本不是标签时 end = 0；还看不出来返回 null（final = 已经写完了，一定有结论）。
 * 引号没闭合、后面的属性或正文会被它吞掉时带 bad：end 只算到最近的 < 或 > 为止，那个属性值也只取前面一截，够说清是哪件事就行。
 */
export function openTag(buf, from, final) {
  const attrs = {};
  const bad = (at, name, value = '') => {
    if (name) attrs[name] = value.split(/["'<\n]/)[0].replace(/\s+[\w-]+\s*=\s*$/, '').trim();
    const stop = at + buf.slice(at).search(/[<>]/);
    const end = stop < at ? buf.length : stop;
    return { attrs, rest: buf.slice(from, end), end: buf[end] === '>' ? end + 1 : end, bad: true };
  };
  const re = /(?:([\w-]+)\s*)?=\s*(["'])|[<>]/g;
  re.lastIndex = from;
  for (let m; (m = re.exec(buf)); ) {
    const [hit, name, q] = m;
    if (hit === '>') return { attrs, rest: buf.slice(from, m.index), end: re.lastIndex };
    if (hit === '<') return bad(m.index);
    const at = re.lastIndex;
    const close = new RegExp(`${q}(?=\\s|/?>)`, 'g');
    close.lastIndex = at;
    const c = close.exec(buf);
    const value = buf.slice(at, c ? c.index : buf.length);
    // 值里有 > 又换了行，或者夹着引号和 >、夹着「属性名="」：这个收尾的引号多半是别处的
    const eaten = value.includes('>') && (value.includes('\n') || (c && value.includes(q)));
    if (eaten || (c ? new RegExp(`[\\w-]\\s*=\\s*${q}`).test(value) : final)) return bad(at, name, value);
    if (!c) return null;
    if (name) attrs[name] = value;
    re.lastIndex = c.index + 1;
  }
  if (!final) return null;
  return Object.keys(attrs).length ? bad(buf.length) : { attrs, rest: '', end: 0 };
}
/** 正则里用：标签名后面到结尾的 >，引号里的 > 不算；引号没闭合时到第一个 > 为止。 */
const REST = `(?:(?:=\\s*(?:"[^"]*"|'[^']*')|=(?!\\s*["'])|[^>=])*|[^>]*)>`;
const ENDS_WITH_TAG = new RegExp(`</?([a-z]+)(?=[\\s/>])${REST}$`);

/** 一段文字里出现过的标签名（只看开始标签，去重）。 */
const namesIn = (text) => [...new Set([...text.matchAll(/<([a-z]+)(?=[\s/>])/g)].map((m) => m[1]).filter(known))];

/** 代码块里出现「结束标签紧跟着另一个标签」：多半是代码块忘了收尾、把后面真正的标签圈了进来，不能当代码。 */
function crosses(region, name) {
  let depth = 0;
  for (const m of region.matchAll(new RegExp(`<(/?)${name}(?=[\\s/>])${REST}`, 'g'))) {
    if (!m[1]) { if (!m[0].endsWith('/>')) depth++; continue; }
    if (depth) { depth--; continue; }
    const next = /^\s*<([a-z]+)(?=[\s/>])/.exec(region.slice(m.index + m[0].length));
    if (next && known(next[1])) return true;
  }
  return false;
}

/**
 * i 处是一串反引号：返回这段代码结束后的位置；不是成对的返回 0；还没写完、看不出来返回 -1（final = 已经写完了）。
 * 行内代码要在同一行内收尾；代码块是从行首开始的三个以上反引号。from 是正文开头，name 是正文所在的标签。
 */
function codeEnd(buf, i, from, name, final) {
  let start = i;
  while (buf[start] === '`') start++;
  const n = start - i;
  const unsure = final ? 0 : -1;
  if (start === buf.length) return unsure;
  const nl = buf.indexOf('\n', start);
  for (const m of buf.slice(start, nl < 0 ? buf.length : nl).matchAll(/`+/g)) {
    if (m[0].length !== n) continue;
    const end = start + m.index + n;
    return end === buf.length ? (final ? end : -1) : end;
  }
  if (nl < 0) return unsure;
  if (n < 3 || buf.slice(Math.max(from, buf.lastIndexOf('\n', i - 1) + 1), i).trim()) return 0;
  const re = new RegExp(`\\n[ \\t]*\`{${n},}(?![\`\\w])`, 'g');
  re.lastIndex = nl;
  const m = re.exec(buf);
  if (crosses(buf.slice(start, m ? m.index : buf.length), name)) return 0;
  if (!m) return unsure;
  const end = m.index + m[0].length;
  return end === buf.length && !final ? -1 : end;
}

/** at 前面的同一行里有话：像是一句话里在提这个标签（紧跟在另一个标签后面的不算）。 */
function saidBefore(buf, from, at) {
  const line = buf.slice(Math.max(from, buf.lastIndexOf('\n', at - 1) + 1), at).trim();
  const tag = ENDS_WITH_TAG.exec(line);
  return Boolean(line) && !(tag && known(tag[1]));
}
/** end 后面的同一行里有话（紧跟着另一个标签、代码块收尾的不算）。 */
function saidAfter(buf, end) {
  const nl = buf.indexOf('\n', end);
  const line = buf.slice(end, nl < 0 ? buf.length : nl).trim();
  const tag = /^<\/?([a-z]+)(?=[\s/>])/.exec(line);
  return Boolean(line) && !line.startsWith('```') && !(tag && known(tag[1]));
}

/**
 * 找 <name> 正文的结尾：同名标签按层数配对，反引号和代码块里的不算。
 * 返回 { at, end }（结束标签的起止）；还没写完返回 null；写完了也配不上、又看不出来时返回 { closers }（见过的结束标签）。
 */
function bodyEnd(buf, from, name, final, partial) {
  if (!final && buf.indexOf(`</${name}`, from) < 0) return null;
  const re = new RegExp(`\`+|<(/?)${name}(?=[\\s/>])`, 'g');
  re.lastIndex = from;
  let depth = 1;
  const marks = []; // 正文里的同名标签
  for (let m; (m = re.exec(buf)); ) {
    if (m[0][0] === '`') {
      const end = codeEnd(buf, m.index, from, name, final);
      if (end < 0) return null;
      if (end) re.lastIndex = end;
      continue;
    }
    const t = m[1] ? { rest: '', end: buf.indexOf('>', re.lastIndex) + 1 } : openTag(buf, re.lastIndex, final);
    if (!t) return null;
    if (!t.end) continue;
    re.lastIndex = t.end;
    if (t.rest.endsWith('/')) continue;
    marks.push({ open: !m[1], at: m.index, end: t.end });
    depth += m[1] ? -1 : 1;
    if (!depth) return marks.at(-1);
  }
  if (!final) return null;
  const closers = marks.filter((k) => !k.open);
  return (!partial && guessEnd(buf, from, marks, closers)) || { closers };
}

/**
 * 层数配不上：正文里单独提到过开始标签。按位置认——夹在一句话中间的是引用，真正的结尾后面不会接着同一行的话。
 * 认错时后面会多出标签或夹着话，由 Scanner 发现（见 doubt）；这里看不出来就返回 null。
 */
function guessEnd(buf, from, marks, closers) {
  if (closers.length === 1) return saidAfter(buf, closers[0].end) ? null : closers[0];
  let depth = 1;
  for (let i = 0; i < marks.length; i++) {
    const k = marks[i];
    if (!k.open) {
      if (--depth) continue;
      return saidAfter(buf, k.end) ? null : k;
    }
    if (!saidBefore(buf, from, k.at)) { depth++; continue; }
    // 一句话里成对的引用：连同它的结束标签一起跳过；单独的开始标签不算
    const pair = marks[i + 1];
    if (pair && !pair.open && !buf.slice(k.end, pair.at).includes('\n') && saidAfter(buf, pair.end)) i++;
  }
  return null;
}

/**
 * 从头往后认顶层的标签。流式和整段解析用同一份：流式时只在「后面再来什么都不会改变结论」时才往前走，所以两边认出来的一致。
 * items[cut] 起边界拿不准（比如指令正文里单独引用了一个结束标签），不执行。
 */
class Scanner {
  constructor({ partial = false } = {}) {
    Object.assign(this, { buf: '', pos: 0, items: [], cut: Infinity, partial });
  }

  /** 能认多少认多少，返回这次新认出来的。final = 输出已经写完。 */
  advance(final) {
    const n = this.items.length;
    while (this.next(final));
    return this.items.slice(n);
  }

  /** 第 k 个标签的边界拿不准：从它起都不执行。回复已经发给用户了，只算它后面的。 */
  doubt(k) { this.cut = Math.min(this.cut, this.items[k].name === 'reply' ? k + 1 : k); }

  /** 上一个带正文的标签和 at 处的标签之间夹着同一行的文字：像是一句话里在引用标签，上一个可能没有真的结束。 */
  checkGap(at) {
    const last = this.items.at(-1);
    if (!last?.closed || last.name === 'check' || last.name === 'note') return;
    const lines = this.buf.slice(last.end, at).split('\n');
    const inline = ORDER.has(last.name) ? lines[0].trim() || lines.at(-1).trim() : lines.length === 1 && lines[0].trim();
    if (inline) this.doubt(this.items.length - 1);
  }

  next(final) {
    const { buf, items } = this;
    const re = /`+|<(\/?)([a-z]+)(?=[\s/>])/g;
    re.lastIndex = this.pos;
    const m = re.exec(buf);
    if (!m) return false;
    const i = m.index;
    const end = i + m[0].length;
    if (m[0][0] === '`') {
      // 顶层的行内代码里是在说这个标签，不是用它；代码块不算（有时整段输出都被包在代码块里）
      const e = m[0].length < 3 ? codeEnd(buf, i, 0, '', final) : end === buf.length && !final ? -1 : 0;
      if (e < 0) return false;
      this.pos = e || end;
      return true;
    }
    const [, closing, name] = m;
    const skip = () => { this.pos = i + 1; return true; };
    if (!known(name)) return skip();
    if (closing) {
      const gt = buf.indexOf('>', end);
      if (gt < 0) return final ? skip() : false;
      this.pos = gt + 1;
      const k = items.findLastIndex((x) => x.name === name && x.closed);
      // 多出来的结束标签：前面那个同名标签的正文里引用过它，结尾认早了。回复后面紧跟着重复写一个的不算
      if (k >= 0 && !(name === 'reply' && k === items.length - 1 && !buf.slice(items[k].end, i).trim())) this.doubt(k);
      return true;
    }
    const t = openTag(buf, end, final);
    if (!t) return false;
    // <file> 要带 path 才算：命令用法里常写「cat <file>」这种占位，不能因此把整段回复吞掉
    if (!t.end || (name === 'file' && !t.attrs.path)) return skip();
    const item = { name, attrs: t.attrs, attrText: t.rest.replace(/\/$/, ''), body: '', start: i, end: t.end };
    if (t.bad) {
      if (!final) return false; // 从它起都不执行，后面的回复也就不能提前发
      const closers = [...buf.slice(t.end).matchAll(new RegExp(`</${name}\\s*>`, 'g'))].map((c) => ({ at: t.end + c.index, end: t.end + c.index + c[0].length }));
      return this.unclosed(Object.assign(item, { bad: true }), closers);
    }
    if (BODY.has(name) && !t.rest.endsWith('/')) {
      const b = bodyEnd(buf, t.end, name, final, this.partial);
      if (!b) return false;
      if (b.closers) return this.unclosed(item, b.closers);
      Object.assign(item, { body: buf.slice(t.end, b.at), end: b.end, closed: true });
    }
    this.checkGap(i);
    items.push(item);
    this.pos = item.end;
    return true;
  }

  /** 写完了还没找到结尾（没写结束标签、输出断在半路，或配不上），或者开始标签里的引号没闭合（bad）。 */
  unclosed(item, closers) {
    const { buf, items } = this;
    const { name, end } = item;
    const before = buf.slice(items.at(-1)?.end ?? 0, item.start).split('\n').at(-1).trim();
    const loose = !closers.length && !(item.bad && namesIn(buf.slice(end)).length); // 引号没闭合、后面还有标签：不能当文字放过去
    // 核对单只进日志；普通文字里提到一个标签名：当文字
    if (name === 'check' || name === 'note' || (loose && (before || (!items.length && !this.partial && name !== 'reply' && !item.attrText.trim())))) {
      this.pos = end;
      return true;
    }
    this.checkGap(item.start);
    items.push(item);
    this.pos = buf.length;
    if (name !== 'reply' || this.partial) {
      item.body = buf.slice(end);
      this.cut = Math.min(this.cut, items.length - 1);
      return true;
    }
    // 回复照样发：到第一个结束标签，或后面第一个另起一行的标签为止。它后面还有东西的话都不执行
    const next = [...buf.slice(end).matchAll(/\n[ \t]*<([a-z]+)(?=[\s/>])/g)].find((m) => known(m[1]));
    const stop = closers[0]?.at ?? (next ? end + next.index : buf.length);
    Object.assign(item, { body: buf.slice(end, stop), end: closers[0]?.end ?? stop });
    if (closers.length || namesIn(buf.slice(end)).length) this.doubt(items.length - 1);
    return true;
  }
}

/**
 * 整段解析出顶层的标签：{ items: [{ name, attrs, body, … }], unclear? }。partial = 输出断在半路（router 中途出错）。
 * unclear：边界拿不准、没有执行的那一段 { names: 里面出现的标签名, name, title: 打头那件事, text: 原文, quote?: 是因为引号没闭合 }；没有这种情况就不带。
 */
export function parseTags(text, { partial = false } = {}) {
  const s = new Scanner({ partial });
  s.buf = String(text || '');
  s.advance(true);
  const last = s.items.at(-1);
  // 断在半路：最后这条指令的结束标签后面还接着话，多半也是引用
  if (partial && last?.closed && ORDER.has(last.name) && s.buf.slice(last.end).split('\n')[0].trim()) s.doubt(s.items.length - 1);
  if (s.cut === Infinity) return { items: s.items };
  const first = s.items[s.cut];
  const rest = s.buf.slice(first ? first.start : s.items[s.cut - 1].end);
  const names = [...new Set([...(first ? [first.name] : []), ...namesIn(rest)])];
  // 打头的那件事：从拿不准的地方起第一个会让系统做事的标签
  const head = names.find((n) => ORDER.has(n)) || names.find((n) => !SAYS.has(n)) || '';
  const tag = head ? new RegExp(`<${head}(?=[\\s/>])`).exec(rest) : null;
  const { attrs: a, end = 0 } = tag ? openTag(rest, tag.index + tag[0].length, true) : { attrs: {} };
  const title = a.title || a.task || a.id || a.req || (end ? rest.slice(end).split('<')[0].replace(/\s+/g, ' ').trim().slice(0, 30) : '');
  const quote = Boolean((first || s.items[s.cut - 1]).bad);
  return { items: s.items.slice(0, s.cut), unclear: { names: names.filter((n) => !SAYS.has(n)), name: head, title, text: rest.trim(), ...(quote && { quote }) } };
}
export function parseRouterOutput(text, opts) {
  const { items, unclear } = parseTags(text, opts);
  const of = (name) => items.filter((t) => t.name === name);
  const replies = of('reply').map((t) => t.body.trim()).filter(Boolean);
  const tasks = [];
  for (const { attrs: a, body } of of('task')) {
    const prompt = body.trim();
    if (!prompt) continue;
    const task = {
      prompt,
      cwd: a.cwd || '',
      engine: a.engine || '',
      title: a.title || prompt.slice(0, 30),
      resume: a.resume || '',
      slug: slugify(a.slug),
      mode: a.mode === 'read' ? 'read' : 'write',
    };
    // model 可选：不合法的忽略（按缺省选模型），记一笔日志
    if (a.model !== undefined) {
      const model = cleanModel(a.model);
      if (model) task.model = model;
      else log(`ignored invalid task model attribute: ${JSON.stringify(a.model.slice(0, 120))}`);
    }
    tasks.push(task);
  }
  // 后台只读查询，一轮可以有多个
  const lookups = of('lookup').filter((t) => t.body.trim()).map((t) => ({ prompt: t.body.trim(), cwd: t.attrs.cwd || '' }));
  // 后台动手小兵（完整权限），一轮可以有多个；resume = 接着之前某次执行的会话做
  const runs = of('run').filter((t) => t.body.trim()).map(({ attrs: a, body }) => {
    const model = a.model === undefined ? '' : cleanModel(a.model);
    return { prompt: body.trim(), cwd: a.cwd || '', resume: a.resume || '', ...(model ? { model } : {}) };
  });
  const cancels = of('cancel').map((t) => t.attrs.id).filter(Boolean);
  // 由系统脚本合并任务分支
  const merges = of('merge').filter((t) => t.attrs.task).map(({ attrs: a }) => ({ task: a.task, push: a.push === 'true' || a.push === '1' }));
  const decisions = [
    ...of('allow').filter((t) => t.attrs.req).map(({ attrs: a }) => ({ req: a.req, allow: true, message: '', notify: a.notify || '' })),
    ...of('deny').filter((t) => t.attrs.req).map((t) => ({ req: t.attrs.req, allow: false, message: t.body.trim() })),
  ];
  let bind; // undefined = 不变；'' = 解绑；其他 = 绑定到这个目录
  for (const t of of('bind')) if (t.attrs.cwd) bind = t.attrs.cwd;
  if (of('unbind').length) bind = '';
  // 任务结束后还有事等用户决定；内容留空 = 这件事已有答复（由 router.mjs 判断算不算数）
  const waits = of('waiting').filter((t) => t.attrs.task).map((t) => ({ task: t.attrs.task, what: t.body.trim().slice(0, 120) }));
  // 用户同意后关闭任务；force = 有未了结的事也关；basis = 凭有条件授权关时的核实依据
  const closes = of('close').map(({ attrs: a }) => ({ task: a.task || a.id, force: a.force === 'true', ...(a.basis?.trim() && { basis: a.basis.trim() }) })).filter((c) => c.task);
  const grants = of('grant').map(({ attrs: a, body }) => ({ action: a.action || '', task: a.task, req: a.req, quote: body.trim() }));

  // 去掉核对单之后的原文：那是 router 找用户做决定前填的，只进日志不发给用户
  const said = items.filter((t) => t.name !== 'check');
  const bare = of('check').reduceRight((s, t) => s.slice(0, t.start) + s.slice(t.end), String(text || '')).trim();
  // 没有任何标签：整段文字当作回复
  if (!said.length && !unclear && bare) replies.push(bare);
  const out = { reply: replies.join('\n\n'), replies, tasks, lookups, runs, merges, cancels, decisions, bind, waits, closes, grants };
  // 误报说明只在单独输出时才算；混着别的标签或文字时忽略，也不当普通回复发出去
  if (said.length === 1 && said[0].name === 'note' && !unclear && bare === String(text).slice(said[0].start, said[0].end)) out.note = said[0].body.trim();
  if (unclear) out.unclear = unclear;
  return out;
}

/**
 * 流式解析：router 的输出一边生成一边喂进来，返回刚写完的顶层 <reply>…</reply>（去掉首尾空白，空的不算）。
 * 正文里引用的 <reply> 字样不算；前面有指令的边界拿不准时，后面的也不提前发。
 */
export function replyStreamer() {
  const s = new Scanner();
  return {
    push(delta) {
      s.buf += delta;
      const from = s.items.length;
      return s.advance(false).filter((t, i) => t.name === 'reply' && from + i < s.cut).map((t) => t.body.trim()).filter(Boolean);
    },
    get text() { return s.buf; },
  };
}

/** 按长度切分消息，尽量在换行处断开。 */
export function chunkText(text, max = 3500) {
  const out = [];
  let rest = String(text);
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest) out.push(rest);
  return out;
}

/** 内部记录用的截断：超过 max 字时截掉后面，并在截断处标上省略号和原文总长度。 */
export function clipNote(text, max = 800) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…（共 ${s.length} 字）` : s;
}
