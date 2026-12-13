---
name: botproxy
description: 启动 / 停止 / 查看飞书或 Lark 的 bot 代理（botproxy），并引导用户完成飞书 / Lark 一侧的配置。用户说「启动飞书 bot」「启动 Lark bot」「开 bot」「botproxy」「bot 状态」「停掉 bot」时使用。启动后用户在飞书里和 bot 对话，实际由本机的 router 会话接话，并把任务派给后台的 claude -p / codex exec。
---

# botproxy

botproxy 是一个本机常驻进程：飞书长连接收消息 → router（无工具的 claude 会话）→ 后台子任务（`claude -p` / `codex exec`）→ 结果由 router 转述回飞书。你（当前会话）只负责管理这个进程和引导用户配置，不要自己充当 router。

命令入口是本 skill 目录上一级的 `bin/botproxy.mjs`（skill 目录是指向仓库 `skill/` 的链接，先用 `readlink -f` 找到真实路径）。下文写作 `botproxy <命令>`，实际执行 `node <仓库>/bin/botproxy.mjs <命令>`。

## 每次使用先更新

守护进程运行时每 10 分钟自己检查一次，空闲时（没有任务、没有等确认的请求、最近没有对话）自动升级并重启，所以 bot 一般是最新的。但你现在读到的这份说明可能是旧的。**做任何事之前先运行 `update`**：它把本机的 botproxy（代码和这份 skill 在同一个仓库）快进到远端最新，守护进程版本落后且没有任务时顺带重启。

- 输出里有 `SKILL_UPDATED` 时，重新读一遍本文件，按新的说明继续，不要沿用刚才读到的内容。
- 输出说没有更新（本地有改动、连不上远端等）时，把原因告诉用户一句，然后继续。

| 用户想做的 | 命令 |
|---|---|
| 更新到最新 | `update` |
| 启动（会先自动更新） | `start` |
| 停止 | `stop` |
| 重启（改了配置后） | `restart` |
| 看状态、版本与最近任务 | `status` |
| 看日志 | `logs 60` |

## 启动

先运行 `update`，再运行 `start`。成功就用一句话告诉用户可以去飞书对话了。提示缺凭据或没有允许的用户时，进入下面的引导。

## 引导用户配置飞书 / Lark

用户不需要看文档，由你带着做。**一次只给一步**，等用户说做完了再给下一步；用户卡住时问他页面上看到了什么。

0. **先问用户用的是飞书还是 Lark**（国内版是飞书，国际版是 Lark，两者的应用和账号不通用）。用 Lark 时在 `init` 之后把配置里的 `feishu.domain` 改成 `"lark"`；下面的步骤两边相同，只是网址不同、界面是英文。
1. **建应用**：打开开发者后台——飞书 https://open.feishu.cn/app ，Lark https://open.larksuite.com/app ——点「创建企业自建应用」（Create Custom App），名称随意（比如「我的 Claude」）。
2. **开机器人**：进入应用 →「添加应用能力」→ 添加「机器人」。
3. **开权限**：「权限管理」（Permissions & Scopes）里开通下面八项，缺任何一项都会有功能用不了。页面上有「批量导入」（Batch import）时，把这段 JSON 贴进去一次开完；没有就逐个搜索开通。

   ```json
   {"scopes":{"tenant":["im:message","im:message:send_as_bot","im:message.p2p_msg:readonly","im:message.group_at_msg:readonly","im:message.group_msg","im:chat","im:message.reactions:read","im:resource"],"user":[]}}
   ```

   | 权限 | 没有它会怎样 |
   |---|---|
   | `im:message` | 收发消息的基础权限；在话题里回复、Pin / 取消 Pin 进行中的任务也靠它 |
   | `im:message:send_as_bot` | bot 发不出消息 |
   | `im:message.p2p_msg:readonly` | 收不到私聊消息 |
   | `im:message.group_at_msg:readonly` | 收不到群里 @ bot 的消息 |
   | `im:message.group_msg` | 项目群里每句话都得 @ bot 才有反应（开了就不用 @） |
   | `im:chat` | 不能自动建项目群（bot 会回「Access denied … im:chat」）；也用于读群成员的名字 |
   | `im:message.reactions:read` | 收不到表情回复（点 OK 不算数）；还要在第 6 步订阅 `im.message.reaction.created_v1` |
   | `im:resource` | bot 发不了图片（做出的 logo、截图只能给路径或预览地址）；接收用户发来的图片和文件不需要它 |

   完整清单与事件也写在仓库 README 的「需要的权限与事件」一节，两处保持一致；代码里新用到权限时两处一起更新。

   🔴 权限是随版本生效的：之后任何时候补开权限，都要再「创建版本 → 发布」一次，否则不生效。
4. **拿凭据**：「凭证与基础信息」页有 App ID 和 App Secret。运行 `init`，请用户自己把这两项填进 `~/.config/botproxy/config.json` 的 `feishu.appId` / `feishu.appSecret`，填好告诉你。不要让用户把 Secret 贴进对话；如果已经贴了，由你写进配置文件，不要回显。
5. **启动**：运行 `start`。这一步要先于下一步：飞书保存「长连接」方式时要求应用已经有在线的连接。
6. **订阅事件**：「事件与回调」→ 订阅方式选「使用长连接接收事件」→ 添加事件 `im.message.receive_v1` 和 `im.message.reaction.created_v1`（消息被表情回复，可选：有了它，用户点个 OK 表情就算回复）。其中 `im.message.receive_v1`（接收消息）。
7. **发布**：「版本管理与发布」→ 创建版本 → 发布。企业有审核的话等管理员通过。
8. **登记本人**：请用户在飞书里搜到这个 bot，随便发一条消息。bot 会回复他的 open_id（`ou_` 开头）。请用户把它发给你，你写进配置的 `feishu.allowedOpenIds`，然后 `restart`。在这之前 bot 不执行任何东西。
9. **完成**：告诉用户现在私聊 bot，说想处理哪个项目（本机目录或 GitHub 地址），bot 会建好项目群并发群名片，之后在群里说要做什么。

bot 回复里出现 `Access denied` 或「还没有 … 权限」：按第 3 步补开那一项，再发布一个新版本，不需要重启 botproxy。

哪一步之后收不到消息或没有回复：运行 `logs 60` 看原因，对照上面的步骤检查（最常见的是没发布版本、没订阅事件、权限没开）。

## 工作方式（回答用户问题时用）

- 私聊 bot 是前台，不接活：它问用户要处理哪个项目，自动建一个项目群并绑定目录（GitHub 地址会克隆到 `worker.workspaceRoot` 下）。没有 `im:chat` 权限时 bot 会提示手动建群再 `/bind`。
- 一个 botproxy 管多个项目，每个群有自己的 router 会话。不要为多个项目起多个 botproxy：同一个飞书应用多开会互相抢消息。
- 改代码的任务在 git 仓库里各自得到一个 worktree（`worker.worktreeRoot` 下）和 `botproxy/<任务号>` 分支（任务号是 router 起的英文短名，如 `upgrade-supercli`），主目录不动；没有改动的自动清理，有改动的保留到用户发 `/clean <任务号>`。
- 大总管（私聊前台和项目群的 router）自己有工具（`router.tools`：读写文件、搜索、上网、ls / mkdir、git 查看与 add / commit / merge），一两分钟内能做完的事自己做（答疑、小改动、合并已完成任务的分支）；耗时的活才派任务，因为它处理期间收不到新消息、也没法替子代理确认。删除、push 等不在它的工具里。私聊里要新项目时，它会在工作区下建好目录（并初始化 git）、开群，并把用户已经说的需求直接带进群里处理。
- 表情也算回复：用户在 @ 他的通知（或任务起始消息）上点 OK / 👍 / DONE 等于回复「可以」，点 No / 👎 等于「不要」，其他表情原样交给 router 理解。需要在开发者后台「事件与回调」里订阅「消息被表情回复」（`im.message.reaction.created_v1`），并开通它要求的权限、发布版本；没订阅时表情收不到，其余不受影响。
- 排查、调研、咨询：大总管一两分钟内能答的直接答；答不完的建只读任务。和某个项目有关的在那个项目的干活群里做，不为一次排查单独建群；和任何项目都无关的统一放进通用群（目录 `general`）。
- 只有一个 owner（`feishu.allowedOpenIds` 的第一个）：只有他能私聊派活、用干活群、做决定。干活群里别人说话一律不理，所以不要往干活群拉人。
- 别人来问问题：私聊 bot 即可，bot 拉一个咨询群（「咨询 · 姓名」，里面是 bot、owner、提问人）并把问题带过去。这个人第一次来时要 owner 在群里回复「可以」或点 OK 才开始处理，之后不用再确认。咨询群只做只读的排查和调研（任务一律只读，大总管也只有读的工具）；涉及改动时大总管向 owner 说明，owner 同意后由它转到对应项目的干活群建任务。`consult.excludeProjects` 列出不让咨询群碰的项目目录名（只拦任务的工作目录，是尽力而为的限制）。
- 预览规则：要给用户看页面、设计稿、原型、HTML 报告时，不给 localhost 地址（用户在飞书里打不开），而是执行 `node <项目目录>/bin/botproxy.mjs preview <端口|目录|HTML 文件> [分钟]` 生成 Cloudflare 临时隧道地址（`*.trycloudflare.com`）发给用户。有效期默认 15 分钟、最多 120，到时自动关闭；`preview stop` 立即关掉全部。地址谁拿到都能打开，只预览要给用户看的内容。没装 cloudflared 时 Linux 上会自动下载官方二进制到 `~/.config/botproxy/bin/`，macOS 先 `brew install cloudflared`。
- 图片和文件：用户发来的图片、文件、图文混排会下载到 `~/.config/botproxy/files/`，路径交给大总管，它能直接看图，也会把路径带给子任务。大总管可以把本机图片直接发到群里（需要 `im:resource`）。
- 普通群聊里用 bot：owner 在任何没绑定项目的群里 @ bot，这个群就按咨询群对待——群里的人 @ bot 都可以问（只读排查调研），不 @ 不响应；要改动由 owner 同意后转到干活群。回复 / 引用一条消息再 @ bot 说「看这个」，bot 会把被引用的内容（含图片）取回来一起看；每次在普通群里被 @，它还会取这个群最近 30 条聊天记录当上下文（需要「获取群组中所有消息」权限）。要把自己建的群改成干活群，owner 在群里发 `/bind <目录>`。
- 解散群：owner 在群里说「解散这个群」或发 `/disband`，bot 解散它自己建的群（干活群、咨询群）并清掉绑定，项目目录不动；群里有任务在跑时会拒绝。别人建的群 bot 解散不了。owner 直接退出 bot 建的群也行：bot 启动时和之后每 10 分钟检查一次，owner 不在的群自动解散并清掉记录。
- 副 owner：owner 对 bot 说「把 @某人 设为副 owner」或发 `/deputy @某人` 指定副 owner，`/deputy remove @某人` 撤销，`/deputy` 查看。副 owner 除了不能指定 / 撤销副 owner，其余和 owner 一样（私聊建项目、在干活群派活、确认操作、解散群）。注意：副 owner 等于能在这台机器上让 bot 执行任意任务，只给信得过的人。
- 记忆：owner / 副 owner 说的长期要求（「以后都…」「不要再…」「记住…」、会重复遇到的纠正、稳定的事实）bot 会记成规则并告诉你记了什么，之后每次对话和每个任务都带上；一次性的指令不记，提问人的话不记，密钥不记。`/rules` 查看，`/forget 编号` 去掉。
- owner / 副 owner 用过 bot 的普通群里，他们说的每句话 bot 都看（不用 @），是否与它有关由它判断；别人仍然要 @。
- 大总管的权限是完整的（`router.tools` 默认含不设限的 Bash、读写、联网）：只是按规矩把耗时的、改代码的活派给任务，不可逆或对外的操作先问 owner / 副 owner。它会读绑定项目的 CLAUDE.md / AGENTS.md 并遵守。咨询群和非 owner 的轮次始终只读。要收紧就在配置里把 `router.tools` 改成带范围的写法。
- 任务要少：一个需求派一个任务（`claude -p`），分工与并行由这个任务用自己的 subagent 完成，机械性的活（跑测试、核对、查找）用 haiku，方案设计、核心实现、审查保持高级模型。任务事件里 router 不会自动再派任务，确实要接着做时先问用户。
- 每个任务在群里有自己的话题：bot 在主聊天流发一条「▶ 任务号 标题」并Pin（任务结束后取消 Pin），这个任务的进度和完整记录都回在这条消息的话题里，话题里不 @ 人。需要用户回复或知道的事（任务结束、要他决定的确认、值得知道的提示）发在主聊天流里 @ 他；用户回复这条 @ 消息就等于在话题里回复，bot 会在话题里记一句「收到 xx 的回复：…」。自动 Pin需要应用有 Pin 消息的权限，没有时 bot 会在群里报出缺哪一项。
- 任务概况：每隔 `worker.digestMin` 分钟（默认 5），情况和上次看时不同、群里又安静了一会儿的话，由一个便宜的观察员模型（`worker.digestModel`，默认 haiku）看当前任务情况和群里最近说过的话，觉得值得说就提给 router；发不发、说什么由 router 决定，消息也由 router 在主聊天流发。有事等用户超过半小时会再看一次。`/status` 随时可看固定格式的概况（任务号可点进话题）。
- 进度汇报：任务运行 2、5、10 分钟（之后每 10 分钟）时，router 看一眼子代理的新动作，有阶段性进展或疑似卡住才在话题里说一两句，没有新信息就不说。间隔在配置的 `worker.progressMin`，设成 `[]` 关闭。
- 子代理遇到没有预先放行的操作时交给 router：用户说过的事直接允许（不逐条通知，任务结束时汇总条数），超出范围或不可逆的事转问用户。
- 绑定了项目的群里，开通 `im:message.group_msg` 后不用 @ bot；没开通时飞书只把 @ bot 的消息送过来，不 @ 就没有反应。没绑定项目的群里只响应 @。群内指令：`/status`、`/bind <目录>`、`/unbind`、`/new`、`/cancel <任务号>`、`/clean <任务号>`、`/approvals <任务号>`（看 router 代用户允许了哪些操作）。
- 子任务预先放行的操作在配置的 `worker.claudeArgs` / `worker.codexArgs` 里，工作目录限制在 `worker.workspaceRoot` 之下。用户要求放宽时改这里并 `restart`，改之前说明影响：这个 bot 能在本机执行命令。
- 自动升级可在配置里关：`autoUpdate.enabled: false`。它会自动运行仓库远端的最新代码，所以能向那个仓库推送的人就能控制这台机器上的 bot。
- 不连飞书的本地验证：`chat`（终端里用「@私聊 文字」「@g1 文字」切换会话）。
