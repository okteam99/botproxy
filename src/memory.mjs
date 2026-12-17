// 大总管的记忆：owner / 副 owner 说过的、以后都适用的规则。存在 state.data.rules 里，每一轮都带给大总管。
export const chatScope = (chatId) => `chat:${chatId}`;
/** 规则的适用范围，给人看的说法。here = 当前会话。 */
export function scopeLabel(state, scope, here) {
  if (scope === 'global') return '所有项目';
  if (scope.startsWith('chat:')) {
    const id = scope.slice(5);
    if (id === here) return '本群';
    const c = (state.data.consults || {})[id];
    return `群「${(state.data.groups || {})[id]?.name || (state.data.chatNames || {})[id] || (c?.p2p ? '私聊' : c?.name) || id}」`;
  }
  return `项目 ${scope.split('/').pop()}`;
}

/** 适用于某个会话的规则（全局 + 这个项目 + 这个群自己的），拼成给模型看的一段。 */
export function rulesBlock(state, dir, chatId) {
  const mine = chatId ? chatScope(chatId) : null;
  const list = (state.data.rules || []).filter((r) => r.scope === 'global' || (dir && r.scope === dir) || (mine && r.scope === mine));
  if (!list.length) return '';
  const tag = (r) => (r.scope === 'global' ? '' : r.scope === mine ? '（本群的规范）' : '（本项目）');
  return `\n\n【owner 定下的规则】（长期有效，照着做；与用户这次的明确要求冲突时以这次为准，并提醒他规则是否要改。标着「本群的规范」的只在这个群里适用，是他对这个群交代的长期职责）\n${list.map((r) => `#${r.id}${tag(r)} ${r.text}`).join('\n')}`;
}

/** 处理模型输出里的 <remember> / <forget>，返回要告诉用户的话（没有则为空串）。 */
export function applyMemory(state, raw, { dir, by, chatId, resolveChat } = {}) {
  state.data.rules ||= [];
  const out = [];
  for (const m of raw.matchAll(/<remember((?:\s+\w+="[^"]*")*)\s*>([\s\S]*?)<\/remember>/g)) {
    const attr = (n) => (new RegExp(`\\b${n}="([^"]*)"`).exec(m[1]) || [])[1];
    const text = m[2].trim().replace(/\s+/g, ' ').slice(0, 500);
    // chat="群名或群号"：记到另一个群的规范里（主人在私聊里给某个群定规矩）
    let target = chatId; const named = attr('chat');
    if (named) {
      target = resolveChat ? resolveChat(named) : null;
      if (!target) { out.push(`没有记：找不到叫「${named}」的群（我得先在那个群里）。`); continue; }
    }
    m[1] = attr('scope');
    if (!text || state.data.rules.some((r) => r.text === text)) continue;
    if (state.data.rules.length >= 100) { out.push('规则已经有 100 条了，没有再记；用 /rules 看看有没有可以 /forget 的。'); break; }
    const id = (state.data.ruleSeq = (state.data.ruleSeq || 0) + 1);
    const scope = (m[1] === 'chat' || named) && target ? chatScope(target) : m[1] === 'project' && dir ? dir : 'global';
    state.data.rules.push({ id, text, scope, by: by || '', at: Date.now() });
    out.push(scope.startsWith('chat:') ? `📌 已记到${target === chatId ? '本群' : scopeLabel(state, scope, chatId)}的规范 #${id}（只在${target === chatId ? '这个' : '那个'}群里适用）：${text}` : `📌 记为规则 #${id}（${scope === 'global' ? '所有项目' : '本项目'}）：${text}`);
  }
  for (const m of raw.matchAll(/<forget\s+id="(\d+)"\s*\/?>/g)) {
    const i = state.data.rules.findIndex((r) => r.id === Number(m[1]));
    if (i >= 0) out.push(`已去掉规则 #${m[1]}：${state.data.rules.splice(i, 1)[0].text}`);
  }
  if (out.length) state.save();
  return out.length ? `${out.join('\n')}\n（/rules 查看全部，/forget 编号 去掉）` : '';
}

export const MEMORY_PROMPT = `- 记忆：owner 和副 owner 说的话里，有些是以后都适用的规则，要记下来。判断标准：
  · 该记：对你或对干活方式的长期要求和偏好（「以后…」「都要…」「不要再…」「默认…」「记住…」）；纠正你的做法、且下次还会遇到的（「不是置顶是 Pin」「预览要给临时链接」）；关于人、项目、环境的稳定事实（谁负责什么、哪个项目对应什么、账号怎么登录）。
  · 不该记：只针对这一件事的指令（「把这个按钮改成红色」）；任务内容本身；一时的状态；提问人（非 owner）说的话；密码、令牌、密钥（只记放在哪里）。
  · 拿不准是一次性还是长期的：照做，并问一句「这条以后都这样吗？」，得到肯定再记。
  记的方式：输出 <remember scope="global">一句完整、脱离上下文也能看懂的规则</remember>；只对当前绑定项目有效的用 scope="project"。用户针对「这个群」交代的长期职责或做法（「在这个群里…」「监控这个群的…」「这个群的事都…」）用 scope="chat"：只在这个群里适用，记成这个群的规范，要写全做什么、发现后怎么处理、找谁。规则变了，先 <forget id="编号"/> 再记新的；用户说不要某条了就 <forget>。系统会告诉用户记了什么。已有的规则在每条输入末尾的【owner 定下的规则】里，照着做；派任务时不用把规则抄进任务指令或带给项目群的需求里——系统会把适用的规则自动附给每个任务和每个群，抄一遍只会让消息变啰嗦；只有这件事特有的要求才写进去。不要重复记已有的。`;
