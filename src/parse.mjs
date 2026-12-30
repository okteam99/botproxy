// 解析 router 的输出。router 没有任何工具，它只能用这三种标签表达意图：
//   <reply>给用户的话</reply>
//   <task cwd="/abs/path" engine="claude|codex" title="短标题" resume="fix-login" model="fable">交给子代理的完整指令</task>
//   <cancel id="fix-login"/>
//   <allow req="r5"/>   <deny req="r5">原因</deny>
//   <close task="fix-login"/>   <close task="fix-login" force="true"/>
//   <lookup cwd="/abs/path">交给后台查询小兵的完整指令</lookup>
//   <merge task="fix-login" push="true"/>   由系统把任务分支合并进主目录（push 可省略）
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

function attrs(s) {
  const out = {};
  for (const m of s.matchAll(/([a-zA-Z_-]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

/** 任务号 / 分支名用的英文短名：小写字母、数字、短横线，最长 32。 */
export function slugify(v) {
  return String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
}

/**
 * 只留顶层的标签：<task>、<lookup>、<handoff> 的正文是写给别人的指令，里面出现的标签字样不是 router 的意图，抹掉。
 * （标签本身和属性保留。）
 */
/** 去掉 <check>…</check>：那是 router 找用户做决定前填的决策核对单，只进日志不发给用户，里面出现的标签字样也不算数。 */
export function stripCheck(text) {
  return String(text || '').replace(/<check\b[^>]*>[\s\S]*?<\/check>/g, '');
}

export function topLevel(text) {
  return String(text || '').replace(/<(task|lookup|run|handoff)\b([^>]*)>[\s\S]*?<\/\1>/g, '<$1$2></$1>');
}

/** 只取独立的误报说明。混用其他标签时忽略说明，但保留任务指令或回复中引用的 <note> 原文。 */
export function splitNote(text) {
  if (!/<note\b/.test(text)) return { raw: text };
  let note;
  const raw = text.replace(/<(reply|task|lookup|run|handoff|note)\b[^>]*>([\s\S]*?)<\/\1>/g, (tag, name, body) => {
    if (name !== 'note') return tag;
    if (tag === text.trim()) note = body.trim();
    return '<silent/>'; // 防止将说明或周边的文字当普通回复发出去
  });
  return { raw, note };
}

export function parseRouterOutput(text) {
  const { raw: full } = splitNote(stripCheck(text));
  // 任务 / 查询的指令从原文取；其余标签只认顶层的
  const src = topLevel(full);
  const replies = [];
  const tasks = [];
  const cancels = [];
  let sawTag = false;

  for (const m of src.matchAll(/<reply>([\s\S]*?)<\/reply>/g)) {
    sawTag = true;
    const t = m[1].trim();
    if (t) replies.push(t);
  }
  for (const m of full.matchAll(/<task\b([^>]*)>([\s\S]*?)<\/task>/g)) {
    sawTag = true;
    const a = attrs(m[1]);
    const prompt = m[2].trim();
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
  const lookups = []; // 后台只读查询，一轮可以有多个
  for (const m of full.matchAll(/<lookup\b([^>]*)>([\s\S]*?)<\/lookup>/g)) {
    sawTag = true;
    const prompt = m[2].trim();
    if (prompt) lookups.push({ prompt, cwd: attrs(m[1]).cwd || '' });
  }
  const runs = []; // 后台动手小兵（完整权限），一轮可以有多个；resume = 接着之前某次执行的会话做
  for (const m of full.matchAll(/<run\b([^>]*)>([\s\S]*?)<\/run>/g)) {
    sawTag = true;
    const prompt = m[2].trim();
    const a = attrs(m[1]);
    if (!prompt) continue;
    const run = { prompt, cwd: a.cwd || '', resume: a.resume || '' };
    const model = a.model === undefined ? '' : cleanModel(a.model);
    if (model) run.model = model;
    runs.push(run);
  }
  for (const m of src.matchAll(/<cancel\b([^>]*?)\/?>(?:\s*<\/cancel>)?/g)) {
    sawTag = true;
    const id = attrs(m[1]).id;
    if (id) cancels.push(id);
  }

  const merges = []; // 由系统脚本合并任务分支
  for (const m of src.matchAll(/<merge\b([^>]*?)\/?>(?:\s*<\/merge>)?/g)) {
    sawTag = true;
    const a = attrs(m[1]);
    if (a.task) merges.push({ task: a.task, push: a.push === 'true' || a.push === '1' });
  }

  const decisions = [];
  for (const m of src.matchAll(/<allow\b([^>]*?)\/?>(?:\s*<\/allow>)?/g)) {
    sawTag = true;
    const a = attrs(m[1]);
    if (a.req) decisions.push({ req: a.req, allow: true, message: '', notify: a.notify || '' });
  }
  for (const m of src.matchAll(/<deny\b([^>]*?)(?:\/>|>([\s\S]*?)<\/deny>)/g)) {
    sawTag = true;
    const req = attrs(m[1]).req;
    if (req) decisions.push({ req, allow: false, message: (m[2] || '').trim() });
  }

  let bind; // undefined = 不变；'' = 解绑；其他 = 绑定到这个目录
  for (const m of src.matchAll(/<bind\b([^>]*?)\/?>/g)) {
    sawTag = true;
    const cwd = attrs(m[1]).cwd;
    if (cwd) bind = cwd;
  }
  if (/<unbind\s*\/?>/.test(src)) { sawTag = true; bind = ''; }
  // 这些标签由 router.mjs 直接从原文里处理；这里只要认得它们，免得只有它们时把原文当回复发出去
  // <file> 要带 path 才算：命令用法里常写「cat <file>」这种占位，不能因此把整段回复吞掉
  if (/<(image|deputy|remember|forget|rescope|handoff|dm|watch)\b[^>]*>|<file\b[^>]*\bpath\s*=\s*"[^"]+"[^>]*>|<disband\s*\/?>|<unwatch\b[^>]*>/.test(src)) sawTag = true;

  const waits = []; // 任务结束后还有事等用户决定；内容留空 = 这件事已有答复（由 router.mjs 判断算不算数）
  for (const m of src.matchAll(/<waiting\b([^>]*)>([\s\S]*?)<\/waiting>/g)) {
    sawTag = true;
    const task = attrs(m[1]).task;
    if (task) waits.push({ task, what: m[2].trim().slice(0, 120) });
  }
  const closes = []; // 用户同意后关闭任务；force = 有未了结的事也关
  for (const m of src.matchAll(/<close\b([^>]*?)\/?>(?:\s*<\/close>)?/g)) {
    sawTag = true;
    const a = attrs(m[1]);
    const task = a.task || a.id;
    if (task) closes.push({ task, force: a.force === 'true' });
  }
  if (/<silent\s*\/?>/.test(src)) sawTag = true; // 明确表示这一轮不需要说话

  if (!sawTag && src.trim()) replies.push(src.trim());
  return { reply: replies.join('\n\n'), replies, tasks, lookups, runs, merges, cancels, decisions, bind, waits, closes };
}

/**
 * 流式解析：router 的输出一边生成一边喂进来，返回刚写完的顶层 <reply>…</reply>（去掉首尾空白，空的不算）。
 * 只认顶层的：<task>、<lookup> 这类带正文的标签里面出现的 <reply> 字样是给子代理的指令，不是回复。
 */
export function replyStreamer() {
  const BLOCK = /^<(check|note|reply|task|lookup|run|deny|waiting|remember|handoff)\b[^>]*>/;
  let buf = '';
  let pos = 0; // 这之前的内容已经处理完
  return {
    push(delta) {
      buf += delta;
      const out = [];
      for (;;) {
        const i = buf.indexOf('<', pos);
        if (i < 0) { pos = buf.length; break; }
        const gt = buf.indexOf('>', i);
        if (gt < 0) { pos = i; break; } // 标签还没写完
        const m = buf.slice(i, gt + 1).match(BLOCK);
        if (!m || m[0].endsWith('/>')) { pos = m ? gt + 1 : i + 1; continue; }
        const close = `</${m[1]}>`;
        const end = buf.indexOf(close, gt + 1);
        if (end < 0) { pos = i; break; } // 正文还没写完
        if (m[1] === 'reply') { const t = buf.slice(gt + 1, end).trim(); if (t) out.push(t); }
        pos = end + close.length;
      }
      return out;
    },
    get text() { return buf; },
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
