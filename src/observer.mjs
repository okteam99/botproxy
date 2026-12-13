// 观察员：便宜的小模型，在 router 的队列之外看任务进度和整体情况，值得说才直接告诉用户。
// 这里只放提示词和输入输出的拼装 / 解析（纯函数）；调用模型和发消息在 router.mjs、daemon.mjs。

const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };

/** 进度检查：值得说就给一两句话，不值得就不说，明显跑偏或卡住才提醒。 */
export const PROGRESS_PROMPT = `你替一个飞书 bot 看一个正在后台运行的任务的进度，判断现在值不值得在这个任务的话题里跟用户说一声。
你会看到：用户交代的事、任务已经运行了多久、上次检查之后子代理做的事（「做：」开头）和说的话（「说：」开头）、以及之前已经汇报过的内容。
值得说：有阶段性进展（查明了原因、定了做法、改完了一部分、开始跑测试、测试结果出来了）。用一两句话说清进展到哪、接下来做什么。说人话，不贴命令、路径和文件清单，用用户交代这件事时用的语言。
不值得说：只是在读文件、搜索、反复尝试这类琐碎动作；或者和之前汇报过的内容相比没有实质变化。不要为了汇报而汇报，拿不准就不说。
需要提醒：做的事明显偏离了用户的要求（在做没让它做的事、改了不该改的地方）；明显在原地兜圈子（同一个操作反复失败）；很久没有任何动静、可能卡住了。只在确实明显时才提醒，普通的慢或者暂时的失败不算。
只输出一行，三选一：
<say>写给用户的一两句话</say>
<silent/>
<alert>一两句话：哪里不对，依据是什么</alert>`;

/** 给进度检查小模型的输入。info = { entries, idleMin, stepCount }。 */
export function progressInput(task, { entries = [], idleMin = 0, stepCount = 0 } = {}, now = Date.now()) {
  const min = Math.round((now - task.startedAt) / 60_000);
  const body = entries.length ? entries.map((e) => clip(e, 320)).join('\n') : `（没有新动作，已经 ${idleMin} 分钟没有动静）`;
  const said = (task.progressSaid || []).length ? task.progressSaid.map((x) => `- ${clip(x, 200)}`).join('\n') : '（还没有汇报过）';
  return `【任务】${task.id}「${task.title}」，已运行 ${min} 分钟，共执行 ${stepCount} 步。`
    + `\n【用户交代的事】\n${clip(task.ask || task.title, 800)}`
    + `\n\n【之前已经汇报过的】\n${said}`
    + `\n\n【上次检查之后子代理做的事和说的话】\n${body}`;
}

/** 解析进度检查的输出。认不出就当不值得说。 */
export function parseProgress(out) {
  const s = String(out || '');
  let m = s.match(/<alert>([\s\S]*?)<\/alert>/);
  if (m && m[1].trim()) return { verdict: 'alert', text: clip(m[1], 300) };
  m = s.match(/<say>([\s\S]*?)<\/say>/);
  if (m && m[1].trim()) return { verdict: 'say', text: m[1].trim().slice(0, 500) };
  return { verdict: 'silent', text: '' };
}

/**
 * 任务概况（直接发的做法）：观察员自己决定发不发，要发就写出放在概况最前面的那句话；
 * 概况里的数字和列表由系统按任务状态生成，不由模型给；「等你回复」的编号事项各写一句建议，也由观察员给（<s n="编号">）。
 */
export const DIGEST_PROMPT = `你替一个飞书项目群里的 bot 判断：现在要不要主动给用户发一条「任务概况」。要发的话，由你写概况最前面的那一两句话，后面的任务列表（进行中、等他回复、最近完成）由系统自动附上，你不用列；但列表里「等你回复」的每一项，要由你写一句建议。
你会看到当前的任务情况，以及群主聊天流里最近的消息（bot 发的通知、用户说的话，带距今多久）。
该发的情况：有事在等用户回复、而最近的消息没提到或已经过了一阵没人理；一批任务都结束了、用户还没看到合起来的结论；有任务跑了很久、期间群里一直没有消息。
不该发的情况：最近的消息已经把这些情况告诉用户了——每个任务结束时 bot 都会单独 @ 用户说结果和要他决定的事，所以「某个任务完成了」「某件事在等他」如果最近的消息里已经有，就不要再说一遍；只有一件事而且刚通知过；用户正在和 bot 对话；和上一次概况相比没有值得说的变化。
拿不准就不发，宁可少打扰。
要发时那一两句话的写法：说最该让用户知道的事（哪件事在等他、哪批活做完了、哪个任务跑了多久在做什么），不重复最近的消息里 bot 已经说过的话，不编造输入里没有的事实和数字，用用户的语言，不超过 80 字。
输入里有【等你回复的事项】时，给每一项写一句建议：该同意还是拒绝、按哪个方案、要不要合并或关闭，带半句理由，不超过 40 字；只依据输入里的信息，看不出该怎么办就建议进话题看详情。用户会直接回「1 同意 2 按建议」。
输入开头写着【这次必须发】时，一定要发。
该发就输出 <post>写给用户的一两句话</post>，有【等你回复的事项】时后面每项一行 <s n="编号">建议</s>；不该就只输出 <skip/>。`;

/** 观察员输入里的【等你回复的事项】（items 来自 buildDigest；没有就是空串）。 */
export const digestAsk = (items = []) => (items.length
  ? `\n\n【等你回复的事项】\n${items.map((w) => `${w.n}. ${w.id}${w.req ? ` 请求 ${w.req}` : ''}「${w.title}」：${w.what}`).join('\n')}`
  : '');

/** 解析观察员的输出：lead = <post> 里那句话（不发为 null）；suggest = 按 item.key 记的建议。 */
export function parseDigest(out, items = []) {
  const m = String(out || '').match(/<post>([\s\S]*?)<\/post>/);
  const suggest = {};
  for (const s of String(out || '').matchAll(/<s\s+n="(\d+)"\s*>([\s\S]*?)<\/s>/g)) {
    const w = items[Number(s[1]) - 1];
    if (w && s[2].trim()) suggest[w.key] = s[2].trim().replace(/\s+/g, ' ').slice(0, 80);
  }
  return { lead: m ? m[1].trim().slice(0, 200) : null, suggest };
}
