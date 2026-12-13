# botproxy

在飞书里和 bot 对话，实际由本机的 Claude 接话并干活。

```
飞书 ⇄ botproxy 守护进程（长连接，不需要公网地址）
          ├─ 私聊 = 前台：问你要处理哪个项目（目录或 GitHub 地址），建好项目群带你过去
          ├─ 项目群 = 一个无工具的 router 会话（claude -p --resume），代表你和子代理沟通
          └─ 任务 = 后台的 claude -p / codex exec；改代码的任务各用一个 git worktree
```

- **router 不动手**：它只能回复你、派任务、取消任务、答复子代理的确认请求。
- **子代理要确认时**：你说过的事 router 直接允许并告诉你；超出范围或不可逆的事转问你。
- **一个 botproxy 管多个项目**：每个群绑定一个项目目录，各有独立的 router 会话。

## 使用

需要 Node ≥ 20，本机已登录的 `claude`（可选 `codex`）。

```bash
npm install
node bin/botproxy.mjs init      # 生成 ~/.config/botproxy/config.json，填飞书 appId / appSecret
node bin/botproxy.mjs start     # 后台启动；stop / restart / status / logs
node bin/botproxy.mjs chat      # 不连飞书，在终端里模拟（「@私聊 文字」「@g1 文字」切换会话）
node bin/botproxy.mjs install-skill   # 把 skill 链接到 ~/.claude/skills 和 ~/.codex/skills
```

飞书开放平台一侧：企业自建应用，开启机器人能力；权限 `im:message`、`im:message:send_as_bot`、`im:chat`；
事件订阅方式选「长连接」，订阅 `im.message.receive_v1`；发布版本。

首次启动后给 bot 发一条消息，它会回你的 open_id；填进配置的 `feishu.allowedOpenIds` 后 `restart`。
在这之前 bot 不执行任何东西。

## 群里的指令

`/status`、`/bind <目录>`、`/unbind`、`/new`、`/cancel <任务号>`、`/clean <任务号>`（清理任务留下的 worktree）。

## 安全

这个 bot 能在本机执行命令。只有 `allowedOpenIds` 里的用户会被响应；子任务预先放行的操作在
`worker.claudeArgs` 里，工作目录限制在 `worker.workspaceRoot` 之下。

## 现状

router、子任务、确认通路、项目绑定、worktree 隔离、私聊前台都用本地终端模拟验证过；
飞书收发、建群、群名片与 codex 引擎还没有在真实环境跑过。

```bash
npm test
```
