# botproxy

在飞书或 Lark 里给 bot 发消息，由你本机的 Claude 接话并干活。

对 Claude Code 或 Codex 说一句：

> 安装并启动 https://github.com/okteam99/botproxy

<sub>AI 读到这里：照 [AGENTS.md](AGENTS.md) 做。</sub>

## 需要的权限与事件

在飞书 / Lark 开发者后台给应用开通（AI 会一步步带你做；这里是完整清单）。**改了权限或事件后要创建并发布一个新版本才生效。**

权限（「权限管理」→ 批量导入下面这段，或逐个搜索开通）：

```json
{"scopes":{"tenant":["im:message","im:message:send_as_bot","im:message.p2p_msg:readonly","im:message.group_at_msg:readonly","im:message.group_msg","im:chat","im:message.reactions:read","im:resource"],"user":[]}}
```

| 权限 | 用来做什么 | 没有它会怎样 |
| --- | --- | --- |
| `im:message` | 收发消息、在话题里回复、Pin / 取消 Pin 进行中的任务、下载用户发来的图片和文件 | bot 不能用 |
| `im:message:send_as_bot` | 以 bot 身份发消息 | bot 发不出消息 |
| `im:message.p2p_msg:readonly` | 接收私聊消息 | 私聊 bot 没反应 |
| `im:message.group_at_msg:readonly` | 接收群里 @ bot 的消息 | 群里 @ 它也没反应 |
| `im:message.group_msg` | 接收群里所有消息 | 项目群里每句话都得 @ bot |
| `im:chat` | 自动建项目群和咨询群、改群名、读群成员名字 | 不能自动建群，要手动建群再发 `/bind <目录>`；别人来问问题时拉不了咨询群 |
| `im:message.reactions:read` | 接收表情回复 | 在通知上点 OK 不算回复，要打字 |
| `im:resource` | 把本机的图片和文件发给你（logo、截图、导出的 CSV） | bot 发不了图和文件，只能给路径或预览地址 |

清单以 `src/scopes.mjs` 为准。bot 启动时会查应用已生效的权限：缺的项会在 owner 的私聊里说明，`botproxy status` 也会列出。

事件（「事件与回调」→ 订阅方式选「使用长连接接收事件」；要先启动 botproxy 才能保存）：

| 事件 | 用来做什么 |
| --- | --- |
| `im.message.receive_v1` | 接收消息，必需 |
| `im.message.reaction.created_v1` | 表情回复，可选 |
| `im.message.recalled_v1` | 消息被撤回，可选：撤回的消息还没处理就不处理（没订阅时，消息等待结束前查一次也能发现） |

建群、表情、发图这三项和「群里所有消息」都是可选的，缺了只是少对应的便利，bot 会在用到时提示缺哪一项。
