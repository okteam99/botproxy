---
name: botproxy
description: 启动 / 停止 / 查看飞书 bot 代理（botproxy）。用户说「启动飞书 bot」「开 bot」「botproxy」「bot 状态」「停掉 bot」时使用。启动后用户在飞书里和 bot 对话，实际由本机的 router 会话接话，并把任务派给后台的 claude -p / codex exec。
---

# botproxy

botproxy 是一个本机常驻进程：飞书长连接收消息 → router（无工具的 claude 会话）→ 后台子任务（`claude -p` / `codex exec`）→ 结果由 router 转述回飞书。你（当前会话）只负责管理这个进程，不要自己充当 router。

命令入口：`node /workspace/botproxy/bin/botproxy.mjs <命令>`

| 用户想做的 | 命令 |
|---|---|
| 启动 | `start` |
| 停止 | `stop` |
| 重启（改了配置后） | `restart` |
| 看状态与最近任务 | `status` |
| 看日志 | `logs 60` |

## 启动流程

1. 运行 `start`。
2. 如果提示缺少飞书凭据：运行 `init`，告诉用户编辑 `~/.config/botproxy/config.json` 填 `feishu.appId` / `feishu.appSecret`（不要让用户把 Secret 贴进对话；如果已经贴了，写进配置文件即可，不要回显）。飞书开放平台一侧需要：自建应用、开启机器人能力、事件订阅方式选「长连接」、订阅 `im.message.receive_v1`、开通 `im:message` 与 `im:message:send_as_bot` 权限并发布版本。
3. 如果提示还没有允许的用户：让用户在飞书里给 bot 发一条消息，bot 会回复他的 open_id；把它写进 `feishu.allowedOpenIds`，再 `restart`。
4. 启动成功后用一句话告诉用户可以去飞书对话了。

## 注意

- 子任务的权限在配置的 `worker.claudeArgs` / `worker.codexArgs` 里预先放行，工作目录限制在 `worker.workspaceRoot` 之下。用户要求放宽时改这里并 `restart`，改之前说明影响：这个 bot 能在本机执行命令。
- 私聊 bot 是前台，不接活：它问用户要处理哪个项目（本机目录或 GitHub 地址，地址会克隆到 `worker.workspaceRoot` 下），自动建一个项目群并绑定，之后的工作都在群里。自动建群需要应用有 `im:chat` 权限；没有时 bot 会提示手动建群再 `/bind`。
- 一个 botproxy 管多个项目：每个飞书群绑定一个项目目录（群里发 `/bind /workspace/项目`，或直接说「这个群绑定到 X」），每个群有自己的 router 会话。不要为多个项目起多个 botproxy（同一个飞书应用多开会互相抢消息）。
- 改代码的任务在 git 仓库里各自得到一个 worktree（`worker.worktreeRoot` 下）和 `botproxy/…` 分支，主目录不动；没有改动的自动清理，有改动的保留到用户发 `/clean <任务号>`。
- 飞书里可用的内置指令：`/status`、`/bind <目录>`、`/unbind`、`/new`（router 开新对话）、`/cancel t3`、`/clean t3`。
- 排查问题先看 `logs`。不连飞书的本地验证：`chat`（终端里直接和 router 对话）。
