// 应用要开通的权限：安装引导（SKILL.md、README）、`botproxy start / status` 的提示、启动时的自检都以这里为准。
// any：有其中任何一个就算开通了（飞书把大权限拆成了细项，开细项也行）；lose：没有它会怎样。

export const REQUIRED_SCOPES = [
  { scope: 'im:message', any: ['im:message'], lose: 'bot 基本不能用：在话题里回复、Pin 任务、取被引用的消息和用户发来的图片文件都靠它' },
  { scope: 'im:message:send_as_bot', any: ['im:message:send_as_bot', 'im:message'], lose: 'bot 发不出消息' },
  { scope: 'im:message.p2p_msg:readonly', any: ['im:message.p2p_msg:readonly', 'im:message.p2p_msg'], lose: '私聊 bot 没反应' },
  { scope: 'im:message.group_at_msg:readonly', any: ['im:message.group_at_msg:readonly', 'im:message.group_at_msg', 'im:message.group_msg'], lose: '群里 @ bot 也没反应' },
  { scope: 'im:message.group_msg', any: ['im:message.group_msg', 'im:message.group_msg:readonly'], lose: '项目群里每句话都得 @ bot 才有反应，不 @ 的话它根本收不到；也取不到群聊记录' },
  { scope: 'im:chat', any: ['im:chat', 'im:chat:create'], lose: '不能自动建项目群和咨询群' },
  { scope: 'im:message.reactions:read', any: ['im:message.reactions:read'], lose: '在通知上点 OK 不算回复，只能打字' },
  { scope: 'im:resource', any: ['im:resource', 'im:resource:upload'], lose: 'bot 发不了图片和文件（截图、logo、导出的文件只能给路径）' },
];

export const REQUIRED_EVENTS = [
  { event: 'im.message.receive_v1', note: '接收消息，必需' },
  { event: 'im.message.reaction.created_v1', note: '表情回复：点 OK 就算同意' },
  { event: 'im.message.recalled_v1', note: '消息被撤回：撤回的消息不再处理' },
];

/** 批量导入用的 JSON。 */
export const scopesJson = () => JSON.stringify({ scopes: { tenant: REQUIRED_SCOPES.map((s) => s.scope), user: [] } });

/** 已生效的权限名列表 → 还缺哪些（REQUIRED_SCOPES 里的项）。 */
export function missingScopes(granted) {
  const have = new Set(granted || []);
  return REQUIRED_SCOPES.filter((s) => !s.any.some((n) => have.has(n)));
}

/** 缺权限时发给 owner / 打在终端里的说明。 */
export function missingText(missing) {
  if (!missing.length) return '';
  return `这个应用有 ${missing.length} 项权限还没生效：\n`
    + missing.map((s) => `- ${s.scope}：${s.lose}`).join('\n')
    + '\n开通方法：开发者后台 → 这个应用 →「权限管理」里搜索开通上面几项 →「版本管理与发布」创建版本并发布（不发布不生效；企业有审核的要等管理员通过）。不用重启我。';
}

/** 安装时一次给全的清单（终端里用）。 */
export function checklistText() {
  return '开发者后台里要做的（缺任何一项都会有功能用不了）：\n'
    + '1. 「权限管理」→ 批量导入这段（没有批量导入就逐个搜索开通）：\n   ' + scopesJson() + '\n'
    + REQUIRED_SCOPES.map((s) => `   - ${s.scope}：没有它 → ${s.lose}`).join('\n') + '\n'
    + '2. 「事件与回调」→ 用长连接接收事件 → 添加（要 botproxy 已启动才能保存）：\n'
    + REQUIRED_EVENTS.map((e) => `   - ${e.event}：${e.note}`).join('\n') + '\n'
    + '3. 「版本管理与发布」→ 创建版本 → 发布。以后每次改权限或事件都要重新发布才生效。\n'
    + '做完后运行 `botproxy status`：会列出还没生效的权限。';
}
