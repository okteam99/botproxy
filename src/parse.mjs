// 解析 router 的输出。router 没有任何工具，它只能用这三种标签表达意图：
//   <reply>给用户的话</reply>
//   <task cwd="/abs/path" engine="claude|codex" title="短标题" resume="fix-login">交给子代理的完整指令</task>
//   <cancel id="fix-login"/>
//   <allow req="r5"/>   <deny req="r5">原因</deny>
//   <close task="fix-login"/>   <close task="fix-login" force="true"/>
//   <lookup cwd="/abs/path">交给后台查询小兵的完整指令</lookup>
// 没有任何标签时，整段文字当作回复。

function attrs(s) {
  const out = {};
  for (const m of s.matchAll(/([a-zA-Z_-]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

/** 任务号 / 分支名用的英文短名：小写字母、数字、短横线，最长 32。 */
export function slugify(v) {
  return String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
}

export function parseRouterOutput(text) {
  const src = String(text || '');
  const replies = [];
  const tasks = [];
  const cancels = [];
  let sawTag = false;

  for (const m of src.matchAll(/<reply>([\s\S]*?)<\/reply>/g)) {
    sawTag = true;
    const t = m[1].trim();
    if (t) replies.push(t);
  }
  for (const m of src.matchAll(/<task\b([^>]*)>([\s\S]*?)<\/task>/g)) {
    sawTag = true;
    const a = attrs(m[1]);
    const prompt = m[2].trim();
    if (!prompt) continue;
    tasks.push({
      prompt,
      cwd: a.cwd || '',
      engine: a.engine || '',
      title: a.title || prompt.slice(0, 30),
      resume: a.resume || '',
      slug: slugify(a.slug),
      mode: a.mode === 'read' ? 'read' : 'write',
    });
  }
  const lookups = []; // 后台只读查询，一轮可以有多个
  for (const m of src.matchAll(/<lookup\b([^>]*)>([\s\S]*?)<\/lookup>/g)) {
    sawTag = true;
    const prompt = m[2].trim();
    if (prompt) lookups.push({ prompt, cwd: attrs(m[1]).cwd || '' });
  }
  for (const m of src.matchAll(/<cancel\b([^>]*?)\/?>(?:\s*<\/cancel>)?/g)) {
    sawTag = true;
    const id = attrs(m[1]).id;
    if (id) cancels.push(id);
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
  if (/<(image|deputy|remember|forget|handoff)\b[^>]*>|<disband\s*\/?>/.test(src)) sawTag = true;

  const waits = []; // 任务结束后还有事等用户决定
  for (const m of src.matchAll(/<waiting\b([^>]*)>([\s\S]*?)<\/waiting>/g)) {
    sawTag = true;
    const task = attrs(m[1]).task;
    if (task && m[2].trim()) waits.push({ task, what: m[2].trim().slice(0, 120) });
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
  return { reply: replies.join('\n\n'), tasks, lookups, cancels, decisions, bind, waits, closes };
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
