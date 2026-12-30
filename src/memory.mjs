import fs from 'node:fs';
import path from 'node:path';

// 大总管的记忆：owner / 副 owner 说过的、以后都适用的规则。存在 state.data.rules 里，每一轮都带给大总管。
export const chatScope = (chatId) => `chat:${chatId}`;
/** 规则的适用范围，给人看的说法。here = 当前会话。 */
export function scopeLabel(state, scope, here) {
  if (scope === 'global') return '本实例全局';
  if (scope.startsWith('chat:')) {
    const id = scope.slice(5);
    if (id === here) return '本群';
    const c = (state.data.consults || {})[id];
    return `群「${(state.data.groups || {})[id]?.name || (state.data.chatNames || {})[id] || (c?.p2p ? '私聊' : c?.name) || id}」`;
  }
  return `项目 ${scope.split('/').pop()}`;
}

const lastRuleId = ({ ruleSeq, rules = [] }) => ruleSeq ?? Math.max(0, ...rules.map(r => r.id));
const applies = (r, dir, chatId) => r.scope === 'global' || (dir && r.scope === dir) || (chatId && r.scope === chatScope(chatId));

/** 适用于某个会话的规则（全局 + 这个项目 + 这个群自己的），拼成给模型看的一段。 */
export function rulesBlock(state, dir, chatId) {
  const list = (state.data.rules || []).filter((r) => applies(r, dir, chatId));
  if (!list.length) return '';
  const tag = (r) => (r.scope === 'global' ? '' : r.scope === chatScope(chatId) ? '（本群的规范）' : '（本项目）');
  return `\n\n【owner 定下的规则】（长期有效，照着做；与用户这次的明确要求冲突时以这次为准，并提醒他规则是否要改。标着「本群的规范」的只在这个群里适用，是他对这个群交代的长期职责）\n${list.map((r) => `#${r.id}${tag(r)} ${r.text}`).join('\n')}`;
}

/** 只在整理时补齐其余层级。用编号计新增量，挪层级不会让下一轮再次触发。 */
export function ruleReview(state, text, { dir, chatId, auto } = {}) {
  const { rules = [], reviewedRuleSeq } = state.data;
  const ruleSeq = lastRuleId(state.data);
  const requested = /^\s*(?:请|帮我|麻烦你|请帮我)?\s*整理(?:一下)?\s*(?:规范|规则)/m.test(text);
  const due = rules.length > 20 && (reviewedRuleSeq == null || ruleSeq - reviewedRuleSeq >= 10);
  if (!requested && !(auto && due)) return null;
  // 自动提醒只整理当前可见的规范，不把别群的内容主动带到这里。
  const other = requested ? rules.filter((r) => !applies(r, dir, chatId)).map((r) => {
    const name = r.scope.startsWith('chat:') ? scopeLabel(state, r.scope, chatId) : r.scope;
    return `#${r.id}（${name}）${r.text}`;
  }) : [];
  const prompt = `\n\n【整理规范】${requested ? '主人要求整理' : `已有 ${rules.length} 条，处理本轮请求后顺便整理当前可见的规范`}。只挪层级直接用 <rescope/>，系统回执。去重、合并、精简、改写、删除先用 <reply> 列编号清单（原规则号、拟改文字或删除理由），等 owner 确认，整理时本轮不用 <forget> 或 <remember>。拿不准先问。${requested ? '' : '主人本轮另交代的新规范照常记。'}`
    + (other.length ? `\n其他范围的规则（仅供整理，不在当前会话执行）：\n${other.join('\n')}` : '');
  return { prompt, ruleSeq, requested };
}

function below(root, dir) {
  const rel = path.relative(root, dir);
  return rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/** 同时检查路径和实际目录，防止同名前缀、.. 或符号链接跨出工作区。 */
function targetScope({ scope, project, chat }, { dir, workspaceRoot, chatId, resolveChat }, moving) {
  scope ??= chat != null ? 'chat' : project != null ? 'project' : moving ? '' : 'global';
  if ((project != null && scope !== 'project') || (chat != null && scope !== 'chat')) throw new Error('目标范围冲突。');
  if (scope === 'global') return scope;
  if (scope === 'chat') {
    const target = chat == null ? chatId : resolveChat?.(chat);
    if (target) return chatScope(target);
    if (chat != null) throw new Error(`找不到叫「${chat}」的群（我得先在那个群里）。`);
    if (!moving && !workspaceRoot) return 'global'; // 兼容没有会话信息的旧调用
    throw new Error('没有目标群。');
  }
  if (scope !== 'project') throw new Error('请指定 global、project 或 chat。');
  if (project == null && dir && !workspaceRoot) return dir; // 兼容旧调用传入的已绑定目录
  const target = project ?? dir;
  if (!workspaceRoot || !target || !path.isAbsolute(target)) throw new Error('请指定项目绝对路径。');
  const abs = path.resolve(target);
  if (!below(workspaceRoot, abs) || !fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()
    || !below(fs.realpathSync(workspaceRoot), fs.realpathSync(abs))) {
    throw new Error(`项目必须是 ${workspaceRoot} 下已存在的目录：${abs}`);
  }
  return abs;
}

export const MEMORY_TAG = /<(remember|forget|rescope)\b/;

/** 处理记忆标签，返回给用户的回执。整理首轮只挪层级，文字变更等下一轮确认。 */
export function applyMemory(state, raw, opts = {}) {
  const { by, chatId, review } = opts;
  const rules = state.data.rules ||= [];
  const out = [];
  let changed = false;
  if (review) state.data.reviewedRuleSeq = review.ruleSeq;
  // 回复中展示的示例和待确认方案不能当成操作。
  const src = raw.replace(/<reply\b[^>]*>[\s\S]*?<\/reply>/g, '');
  const label = (scope) => scopeLabel(state, scope, chatId);
  const additions = [];
  const removals = new Set();
  let invalid = false;
  let blocked = false;
  // 自动提醒可能恰好遇到主人交代新规则；单独新增照常记，删旧再记新的组合一并拦住。
  const movesOnly = review && (review.requested || /<forget\b/.test(src));
  for (const m of src.matchAll(/<(remember|rescope|forget)\b((?:\s+\w+\s*=\s*"[^"]*")*)\s*(?:>([\s\S]*?)<\/\1>|\/?>)/g)) {
    const moving = m[1] === 'rescope';
    if (!moving && movesOnly) { blocked = true; continue; }
    const attrs = Object.fromEntries([...m[2].matchAll(/(\w+)\s*=\s*"([^"]*)"/g)].map(([, k, v]) => [k, v]));
    if (m[1] === 'forget') {
      if (/^\d+$/.test(attrs.id)) removals.add(Number(attrs.id));
      continue;
    }
    try {
      const scope = targetScope(attrs, opts, moving);
      if (moving) {
        const rule = rules.find((r) => r.id === Number(attrs.id));
        if (!rule) throw new Error(`找不到规则 #${attrs.id || '?'}。`);
        if (rule.scope === scope) { out.push(`规则 #${rule.id} 已在${label(scope)}。`); continue; }
        out.push(`📌 规则 #${rule.id} 已从${label(rule.scope)}移到${label(scope)}：${rule.text}`);
        rule.scope = scope;
        changed = true;
      } else {
        const text = (m[3] || '').trim().replace(/\s+/g, ' ').slice(0, 500);
        if (!text) throw new Error('缺少规则内容。');
        additions.push({ scope, text });
      }
    } catch (e) {
      if (!moving) invalid = true;
      out.push(`${moving ? '没有移动' : '没有记'}：${e.message}`);
    }
  }
  // 先检查新规则的目标，再替换旧规则，避免目标无效时只删不记。
  if (blocked) out.push('未改写或删除规则，请先按编号确认整理方案。');
  if (invalid && removals.size) out.push('新规则无效，本轮未替换或删除旧规则。');
  else {
    let seq = lastRuleId(state.data);
    for (const id of removals) {
      const i = rules.findIndex((r) => r.id === id);
      if (i >= 0) {
        out.push(`已去掉规则 #${id}：${rules.splice(i, 1)[0].text}`);
        changed = true;
      }
    }
    for (const { scope, text } of additions) {
      if (rules.some((r) => r.scope === scope && r.text === text)) continue;
      if (rules.length >= 100) { out.push('规则已经有 100 条了，没有再记；可以请我整理规范。'); break; }
      const id = state.data.ruleSeq = ++seq;
      rules.push({ id, text, scope, by: by || '', at: Date.now() });
      changed = true;
      out.push(scope.startsWith('chat:') ? `📌 已记到${label(scope)}的规范 #${id}（只在${scope === chatScope(chatId) ? '这个' : '那个'}群里适用）：${text}` : `📌 记为规则 #${id}（${label(scope)}）：${text}`);
    }
  }
  if (changed || review) state.save();
  return out.length ? `${out.join('\n')}\n（/rules 查看全部，/forget 编号 去掉）` : '';
}

export const MEMORY_PROMPT = `- 记忆：只记 owner / 副 owner 的长期要求、偏好、反复适用的纠正和稳定事实。任务内容、临时指令、提问人的话、密码、令牌和密钥不记。拿不准先问「这条以后都这样吗？」。
  · 调整 bot 的做法优先写成规范，统一靠规范约束，不加代码开关、不改 botproxy 代码；只有机制错误、新增能力、外部接口或工具变化才派任务改代码。
  · <remember scope="global">简洁、独立可懂的一条规范</remember> 适用于整个实例。只涉及某个项目用 scope="project" project="项目绝对路径"（工作区下已有目录），不受当前绑定限制，当前项目可省 project。只涉及某个群用 scope="chat"（别群加 chat="群名或群号"），写清职责和处理方式。
  · 重复不再记，有冲突就合并或更新，不并列追加。删除用 <forget id="编号"/>，更新先删旧再记新。系统自动回执，派活不用抄规则。
  · 主人要求或系统提示「整理规范」时，只挪层级且不改变含义，直接用 <rescope id="编号" scope="project" project="绝对路径"/>（范围同上）。去重、合并、精简改写、删除一律先列编号清单，等 owner 明确确认后只执行同意的项。`;
