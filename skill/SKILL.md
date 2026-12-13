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
| 看 router 每一轮的耗时 | `timing`（可带数字：最近多少轮，缺省 500） |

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
6. **订阅事件**：「事件与回调」→ 订阅方式选「使用长连接接收事件」→ 添加事件 `im.message.receive_v1` 和 `im.message.reaction.created_v1`（消息被表情回复，可选：有了它，用户点个 OK 表情就算回复），也可以加 `im.message.recalled_v1`（消息被撤回，可选：撤回的消息还没处理就不处理）。其中 `im.message.receive_v1`（接收消息）。
7. **发布**：「版本管理与发布」→ 创建版本 → 发布。企业有审核的话等管理员通过。
8. **登记本人**：请用户在飞书里搜到这个 bot，随便发一条消息。bot 会回复他的 open_id（`ou_` 开头）。请用户把它发给你，你写进配置的 `feishu.allowedOpenIds`，然后 `restart`。在这之前 bot 不执行任何东西。
9. **完成**：告诉用户现在私聊 bot，说想处理哪个项目（本机目录或 GitHub 地址），bot 会建好项目群并发群名片，之后在群里说要做什么。

bot 回复里出现 `Access denied` 或「还没有 … 权限」：按第 3 步补开那一项，再发布一个新版本，不需要重启 botproxy。

哪一步之后收不到消息或没有回复：运行 `logs 60` 看原因，对照上面的步骤检查（最常见的是没发布版本、没订阅事件、权限没开）。

## 工作方式（回答用户问题时用）

- 私聊 bot 是前台，不接活：它问用户要处理哪个项目，自动建一个项目群并绑定目录（GitHub 地址会克隆到 `worker.workspaceRoot` 下）。没有 `im:chat` 权限时 bot 会提示手动建群再 `/bind`。
- 一个 botproxy 管多个项目，每个群有自己的 router 会话。不要为多个项目起多个 botproxy：同一个飞书应用多开会互相抢消息。
- 改代码的任务在 git 仓库里各自得到一个 worktree（`worker.worktreeRoot` 下）和 `botproxy/<任务号>` 分支（任务号是 router 起的英文短名，如 `upgrade-supercli`），主目录不动；没有改动的自动清理，有改动的保留到用户发 `/clean <任务号>`（任务还没关闭时，`/clean` 会先按关闭的规矩检查，见下面「关闭任务」）。
- 大总管（私聊前台和项目群的 router）只负责和用户交互、编排任务，缺省不带任何工具（`router.tools: []`）：要看的（文件、代码、git 状态、图片、上网）派后台查询 `<lookup>`，要改的派任务 `<task>`，合并用 `<merge>`（见下面「合并」）。这样它每一轮只是一次很短的模型调用，用户的消息几秒内就有回复。私聊里要新项目时，由系统在工作区下建好目录（并初始化 git）、开群，并把用户已经说的需求直接带进群里处理。想退回「大总管自己带工具、小事自己做」的旧做法，把 `router.tools` 填上工具列表（旧的缺省值见「提速相关的配置」），提示词会自动换回旧的说法。
- 后台查询（`<lookup>`）：router 派一个只读的查询小兵在后台查（读文件、搜索、上网、查看类命令、看用户发来的图片和文件；写操作一律被拒绝），自己立刻回去接话。查询不是任务：不开话题、没有任务号、不进任务概况；查完后 router 把结论回在用户提问的那条消息下（或原来的话题里）。超时、并发上限、连续追查次数、模型在配置的 `worker.lookup` 里（缺省 300 秒、同时 4 个、追查 3 次）；bot 重启时没查完的会自动重查一次。要改文件、跑测试或构建的仍然是任务。
- 表情也算回复：用户在 @ 他的通知（或任务起始消息）上点 OK / 👍 / DONE 等于回复「可以」，点 No / 👎 等于「不要」，其他表情原样交给 router 理解。需要在开发者后台「事件与回调」里订阅「消息被表情回复」（`im.message.reaction.created_v1`），并开通它要求的权限、发布版本；没订阅时表情收不到，其余不受影响。
- 排查、调研、咨询：要翻文件、搜索、上网调研的派后台查询（`<lookup>`），查询几分钟内查不完的大块排查才建只读任务。和某个项目有关的在那个项目的干活群里做，不为一次排查单独建群；和任何项目都无关的统一放进通用群（目录 `general`）。
- 只有一个 owner（`feishu.allowedOpenIds` 的第一个）：只有他能私聊派活、用干活群、做决定。干活群里别人说话一律不理，所以不要往干活群拉人。
- 别人来问问题：私聊 bot 即可，bot 拉一个咨询群（「咨询 · 姓名」，里面是 bot、owner、提问人）并把问题带过去。这个人第一次来时要 owner 在群里回复「可以」或点 OK 才开始处理，之后不用再确认。咨询群只做只读的排查和调研（任务和查询一律只读，`<merge>` 在咨询群里无效）；涉及改动时大总管向 owner 说明，owner 同意后由它转到对应项目的干活群建任务。`consult.excludeProjects` 列出不让咨询群碰的项目目录名（只拦任务的工作目录，是尽力而为的限制）。
- 预览规则：要给用户看页面、设计稿、原型、HTML 报告时，不给 localhost 地址（用户在飞书里打不开），而是执行 `node <项目目录>/bin/botproxy.mjs preview <端口|目录|HTML 文件> [分钟]` 生成 Cloudflare 临时隧道地址（`*.trycloudflare.com`）发给用户。有效期默认 15 分钟、最多 120，到时自动关闭；`preview stop` 立即关掉全部。地址谁拿到都能打开，只预览要给用户看的内容。没装 cloudflared 时 Linux 上会自动下载官方二进制到 `~/.config/botproxy/bin/`，macOS 先 `brew install cloudflared`。
- 图片和文件：用户发来的图片、文件、图文混排会下载到 `~/.config/botproxy/files/`，路径交给大总管；它自己不带工具，要看图片或文件内容时派后台查询去看（查询小兵读得到这个目录，一次约十几二十秒），也会把路径带给子任务。大总管可以把本机图片直接发到群里（需要 `im:resource`）。
- 普通群聊里用 bot：owner 在任何没绑定项目的群里 @ bot，这个群就按咨询群对待——群里的人 @ bot 都可以问（只读排查调研），不 @ 不响应；要改动由 owner 同意后转到干活群。回复 / 引用一条消息再 @ bot 说「看这个」，bot 会把被引用的内容（含图片）取回来一起看；每次在普通群里被 @，它还会取这个群最近 30 条聊天记录当上下文（需要「获取群组中所有消息」权限）。要把自己建的群改成干活群，owner 在群里发 `/bind <目录>`。
- 解散群：owner 在群里说「解散这个群」或发 `/disband`，bot 解散它自己建的群（干活群、咨询群）并清掉绑定，项目目录不动；群里有任务在跑时会拒绝。别人建的群 bot 解散不了。owner 直接退出 bot 建的群也行：bot 启动时和之后每 10 分钟检查一次，owner 不在的群自动解散并清掉记录。
- 副 owner：owner 对 bot 说「把 @某人 设为副 owner」或发 `/deputy @某人` 指定副 owner，`/deputy remove @某人` 撤销，`/deputy` 查看。副 owner 除了不能指定 / 撤销副 owner，其余和 owner 一样（私聊建项目、在干活群派活、确认操作、解散群）。注意：副 owner 等于能在这台机器上让 bot 执行任意任务，只给信得过的人。
- 记忆：owner / 副 owner 说的长期要求（「以后都…」「不要再…」「记住…」、会重复遇到的纠正、稳定的事实）bot 会记成规则并告诉你记了什么，之后每次对话和每个任务都带上；一次性的指令不记，提问人的话不记，密钥不记。`/rules` 查看，`/forget 编号` 去掉。
- owner / 副 owner 用过 bot 的普通群里，他们说的每句话 bot 都看（不用 @），是否与它有关由它判断；别人仍然要 @。
- 默认策略：router 自己判断、直接做，回复只说结论和要 owner 决定的事；有待决的事时每条回复末尾附带序号、带建议的「待你决定」清单，直到他答复。只有这些要 owner / 副 owner 拍板：会丢数据且无法恢复的删除、不在 owner 规则里的合并进主分支 / 推送 / 发布、花钱、对外发消息、改线上或生产配置、读真正的密钥文件，以及核实不了、拿不准的；owner 在这类确认消息本身上点同意类表情（OK、Yes、点赞等）算同意，点在别的消息上不算。这条不因为提速而放松：子代理的这类操作由代码里的硬规则直接上报（任何模型都放行不了），推送只在用户明确同意或 owner 的规则写明默认上线时才做。大总管会读绑定项目的 CLAUDE.md / AGENTS.md 并遵守（改了之后下一轮生效）。咨询群和非 owner 的轮次始终只读。
- 任务要少：一个需求派一个任务（`claude -p`），分工与并行由这个任务用自己的 subagent 完成：查找、读代码摸情况、跑测试这类活交给独立上下文的 subagent 并指定 haiku / sonnet，只回报结论和位置；不用 fork（继承整段上下文，很贵）；方案取舍、核心实现、疑难排查、审查才沿用任务自己的模型。任务还被要求看文件先 grep 再按行读、长输出截取、diff 先看 --stat、测试只看失败部分（`worker.tokenTips`）。任务事件里 router 不会自动再派任务，确实要接着做时先问用户。
- 并发上限与排队：同一项目同时最多跑 `worker.maxPerProject` 个任务（缺省 10），所有项目合计 `worker.maxConcurrent` 个（缺省 50）。超过时新任务不会被拒绝，而是进入排队：群里发「⏳ 任务号 … 排队中：原因，前面还有 N 个」（话题照样建好、照样 Pin），【任务状态】里标 `queued·排队中`，任务概况里多一栏「排队中」；有名额时按先后顺序自动启动（某个项目满了只跳过它的，别的项目照常启动），并在话题里说「▶ 排队约 N 分钟后已开始」。排队中的任务可以 `/cancel <任务号>`（或让 router 取消），取消后直接关闭。排队最多 `worker.maxQueued` 个（缺省 50），bot 重启后还在排队的照样排着。
- 任务没启动成功（排队也满了、目录不存在、续接的任务找不到、排队后到启动时出错等）：系统在群里说一句「✗ … 没有启动」，同时作为一条「[任务没有启动 …]」事件交给 router，写明哪个任务、什么原因，由 router 照实告诉用户并问要不要重派（那一轮 router 不能自己重派）。子代理进程根本起不来（比如找不到 `claude` 命令）时，任务结束的事件里会写明「没有启动成功」。
- 任务的模型：只读任务缺省 sonnet、改代码的缺省 opus（`worker.models`），router 只在用户点名或活明显很难（大范围重构、疑难 bug、核心流程改造）时写 `<task model="fable">`。优先级：`<task model>` > `worker.models` 按 mode 的缺省 > `worker.claudeArgs` 里的 `--model` > claude 默认；传给 claude 的 `--model` 只有一个。续接任务不写 model 就沿用上次的模型（中途换模型会让缓存整段失效）。用的模型写在「▶ 开始」那行和 `/status` 的进行中里。codex 任务不受影响。
- 续接任务前先看旧会话（只对 claude）：旧会话上下文超过 `worker.resumeCheck.maxContextTokens`（缺省 100000，按任务最后一次调用的输入 + 缓存读写算，记在任务上），或离上次结束超过 `maxIdleMin`（缺省 60 分钟，缓存多半已过期），就不接旧会话，而是开新会话，指令前面带上原任务的标题和最初的指令、上一次的指令和结果汇报（每段最多 `carryMaxChars` 字）、分支和 worktree，并说明之前的对话细节要自己看 git log / diff。任务号、话题、Pin、worktree 和分支照旧；「▶ 已开始」那行会说明换会话的原因。旧版本留下的任务没有上下文记录，只看空闲时间。
- 每个任务在群里有自己的话题：bot 在主聊天流发一条「▶ 任务号 标题」并 Pin（任务关闭后才取消 Pin，子代理跑完时不取消），这个任务的进度和完整记录都回在这条消息的话题里，话题里不 @ 人。需要用户回复或知道的事（任务结束、要他决定的确认、值得知道的提示）发在主聊天流里 @ 他；用户回复这条 @ 消息就等于在话题里回复，bot 会在话题里记一句「收到 xx 的回复：…」。自动 Pin需要应用有 Pin 消息的权限，没有时 bot 会在群里报出缺哪一项。
- 关闭任务：子代理跑完不等于这件事了结。任务跑完后进入「待关闭」：话题保持 Pin，继续列在 router 看到的任务状态和任务概况里，直到关闭。
  - 关不关由 router 判断，不问用户「是否关闭」：合并上线了或本来就没有要合并的改动、又没有要 owner 拍板的遗留时直接关，在任务结束那一轮（只能关这个任务）、合并成功（要求推送的也推送成功）那一轮（只能关刚合并的任务），或 owner / 副 owner 说话的一轮。遗留确实要 owner 拍板（要不要合并、要不要另开任务修、失败了重试还是放弃）时，router 把那件事连同建议放进待决定清单，他答复、事情了结后再关；用户也可以直接发 `/close <任务号>`（在任务话题里可以不写任务号，`/close` 不带参数列出待关闭的任务）。查询结果、概况检查、确认请求、提问人触发的轮次里的关闭一律丢弃。
  - 关闭时系统检查四件事：worktree 里有没提交的改动；任务分支有提交没合并进项目主目录当前分支；已合并但还没推送到上游（没有上游不查，以本机记录的上游位置为准，不联网）；还有事等用户决定。有任何一项就不关闭：router 自己关的（任务结束、合并结果那一轮）悄悄不关，任务留在待关闭；owner 说话那一轮里的，把清单发给用户并问是否仍要关闭，用户回复「仍然关闭」或发 `/close <任务号> force` 才强制关闭。检查只用只读的 git 命令，查不了的项（worktree、分支已经没了）跳过。
  - 不用确认、自动关闭的：只读任务（router 转述结果后；还有事等用户决定时等他回复后）、用户自己取消的任务。
  - 续接（接着改）已关闭或待关闭的任务：回到进行中，重新 Pin，跑完后再次待关闭；关闭以最新的那一次为准。
  - `/clean <任务号>` 对没关闭的任务等于同时要求关闭：没有未了结的事就关闭并清理；有就不关也不清理并列出清单，`/clean <任务号> force` 才继续（未提交的改动、没合并的分支仍然不会被删）。
  - 待关闭超过 `worker.closeRemindHours` 小时（默认 24，0 关闭提醒）还没关的，在任务概况里提醒一次，不重复提醒。升级到这个版本之前就结束的任务一律视为已关闭。
- 任务概况：每隔 `worker.digestMin` 分钟（默认 5），情况和上次看时不同、群里又安静了一会儿的话，由一个便宜的观察员模型（`worker.digestModel`，默认 haiku）看当前任务情况和群里最近说过的话（含 bot 自己最近发的，避免重复），觉得值得说就自己写一句开头、由系统直接在主聊天流发出概况，不占 router 的轮次（`worker.digestDirect: false` 退回「观察员只提出来，发不发由 router 定」）。有事等用户超过半小时会再看一次。概况里统计进行中、等你回复、待关闭、最近完成；「等你回复」的事项（确认请求、等他决定的事、待关闭太久的提醒）按 1. 2. 3. 编号，每项附观察员写的一句建议，用户可以直接回「1 同意 2 按建议」。最近一次概况的编号和建议会附在 router 每轮的输入里（24 小时内），用户只回编号时 router 能对上；router 自己回复里的待决定清单也用同样的编号。`/status` 随时可看概况（任务号可点进话题；等你回复的事项缺建议时让观察员补上）。
- 进度汇报：任务运行 2、5、10 分钟（之后每 10 分钟）时，由小模型（`worker.progressModel`，默认 haiku）在 router 的队列之外看一眼子代理的新动作：有阶段性进展就在任务话题里说一两句（不 @ 人），没有新信息就不说；明显跑偏或卡住时才作为一条事件交给 router，由它去问用户（同一个任务 10 分钟内最多一次）。间隔在配置的 `worker.progressMin`，设成 `[]` 关闭；`worker.progressDirect: false` 退回由 router 判断的旧做法。
- 等确认：任务停下来等用户确认时，观察员不把它报成「卡住 / 跑偏」，这期间不做进度检查；改成定时提醒——等了 5 分钟在主聊天流 @ 用户提醒一次，之后隔 10、20 分钟，再往后每 20 分钟（`worker.approvalRemindMin`，默认 `[5, 10, 20]`，`[]` 关闭），提醒里写明是哪个任务、在等哪条确认、多久后没答复按拒绝处理（`worker.approvalTimeoutMin`）。回复提醒就等于在任务话题里回复；答复后重新计时，进度检查的空闲时间也从答复时算起。
- 子代理遇到没有预先放行的操作时，先过系统的确认处理层，只有需要用户拍板的才进 router 的队列：
  - 硬规则（代码写死，任何模型都放行不了，宁可多报）：git push（含强推、删远端分支）、删自己 worktree 之外的东西、`rm -rf`、发布 / 部署（npm publish、docker push、kubectl、terraform apply 等）、改生产配置、花钱、对外发消息或邮件、读写密钥文件、sudo、改主目录或别的 worktree 的 git 状态等，一律上报给 router，由它问用户。
  - 密钥文件只认真正装密钥的：`.env` / `.env.*`（示例文件除外）、名字就叫 credentials / secrets / token / api_key 的数据文件（如 credentials.json、secrets.yaml）和这类目录、`*.pem` / `*.key` / `id_rsa` 等私钥、`~/.ssh`、`~/.aws`、`~/.config` 下的凭据文件、botproxy 自己的 `config.json`（含备份）和 `state.json`。不按 token、key 这类单词匹配文件名：源码和测试（如 `test/tokens.test.mjs`）不算。命令里的相对路径按 `cd` 之后的目录解析；递归读取（`grep -r`、`rg`、`cp -r`、`tar`、`find -exec`、Grep 工具）覆盖到这些目录、或通配符会展开到其中的文件时同样上报。
  - 规则直接放行：读文件、搜索、查看类命令（和后台查询同一套只读名单，含按语法确认只读的 `awk`、不带 `-i` 的 `sed`；只读任务里每一段都是纯读、没有重定向写文件的管道也放行）、构建和测试、在自己的 worktree 或临时目录里写文件、改名、提交到自己的任务分支（提交说明里提到 git push、.env 之类的文字不算）、`node …/botproxy.mjs preview …`、`git push --help` 这类只看帮助的命令（文件名带 publish / release / deploy 的测试也照常放行）、`for` / `while read` 循环和 `$(…)` 里都是放行命令的（如循环查看 `gh pr view`）。awk 带 `system()`、管道、重定向写文件，sed 带 `w` / `e`，都不自动放行。
  - 拿不准的交给小模型（`worker.approval.model`，默认 haiku，不带工具，`timeoutSec` 默认 30 秒）：放行；放行并告知（装依赖、改项目外的文件、改配置、调用写类的外部接口——系统在任务话题里说一句）；上报。小模型出错或超时一律上报。
  - 放行的都记在任务上，`/approvals <任务号>` 能看，标明是「规则放行」「小模型放行」还是「你同意的」。
  - 开关：`worker.approval.auto: false` 整层关掉，全部交给 router（旧做法）；`worker.approval.judge: false` 只关小模型，规则拿不准的都上报。`allowRmRfInWorktree`（默认 false）决定 worktree 里的 `rm -rf` 是否不用上报。
- 合并（`<merge task="任务号" push="true"/>`）：router 发出标签后这一轮立刻结束，合并由系统脚本做（不经过模型），结果作为事件回来由 router 转述。合并进项目主目录当前所在的分支：能快进就快进，否则普通合并；有冲突就 `git merge --abort` 并报告冲突文件；主目录有未提交改动、或同一个仓库已有合并在进行时拒绝。非快进合并要先跑 `router.merge.verify` 里给这个项目配的验证命令（如 `{"/workspace/botproxy": "npm test"}`），通过才推送；没配验证命令的非快进合并不推送并说明原因，验证失败会退回合并前的状态。推送从不强推。`<merge>` 只在 owner / 副 owner 说话的轮次、或该任务结束的那一轮里有效，其他轮次丢弃并记日志。`router.merge.enabled: false` 关掉（此时 router 需要带工具才能自己合并）。
- 用户消息优先：同一个群里，用户的消息排在还没开始处理的任务事件前面（`router.userFirst`）；router 处理一轮期间用户连发的几条合成一条输入交给下一轮（`router.coalesce`，每条保留自己的消息编号，回复引用最后一条；提问人和 owner 的消息不会合在一起）。消息仍然先落盘再处理，重启后重放。
- 回复提前发：router 的输出边生成边解析，每个 `<reply>` 写完就发，其余标签等这一轮结束再执行（`router.streamReplies: false` 退回整轮结束后一起发）。
- 绑定了项目的群里，开通 `im:message.group_msg` 后不用 @ bot；没开通时飞书只把 @ bot 的消息送过来，不 @ 就没有反应。没绑定项目的群里只响应 @。群内指令：`/status`、`/bind <目录>`、`/unbind`、`/new`、`/cancel <任务号>`、`/close <任务号> [force]`（确认关闭任务）、`/clean <任务号> [force]`、`/approvals <任务号>`（看任务期间放行了哪些操作，按规则放行 / 小模型放行 / 你同意的分开标）。
- 子任务预先放行的操作在配置的 `worker.claudeArgs` / `worker.codexArgs` 里，工作目录限制在 `worker.workspaceRoot` 之下。`claudeArgs` 里的 `--model` 只在 `worker.models` 对应的一类为空时才起作用。用户要求放宽时改这里并 `restart`，改之前说明影响：这个 bot 能在本机执行命令。
- 自动升级可在配置里关：`autoUpdate.enabled: false`。它会自动运行仓库远端的最新代码，所以能向那个仓库推送的人就能控制这台机器上的 bot。
- 不连飞书的本地验证：`chat`（终端里用「@私聊 文字」「@g1 文字」切换会话）。

## 提速相关的配置（`~/.config/botproxy/config.json`，改完 `restart`）

目标是用户的消息 5 秒内有回复。每一项都有开关，关掉就回到原来的做法；出问题时先关对应的一项，不用回退版本。

| 配置项 | 缺省 | 作用 / 关掉后 |
|---|---|---|
| `router.tools` | `[]` | 大总管不带工具。填上工具列表（旧缺省：`["Read","Glob","Grep","Edit","Write","WebSearch","WebFetch","Bash"]`）= 自己带工具的旧做法 |
| `router.model` / `router.effort` | `""` | router 用的模型和思考力度，空 = claude 的缺省。实测 sonnet 首条回复约 1.2–1.9 秒，缺省模型约 2–3 秒 |
| `router.timing` | `true` | 每一轮在日志里记一行 `turn-timing`（排队、首个输出、生成、执行与发送、输入类型），`botproxy timing` 汇总 |
| `router.streamReplies` | `true` | `<reply>` 写完就发；`false` = 整轮结束后一起发 |
| `router.userFirst` / `router.coalesce` | `true` | 用户消息优先、连发合并；`false` = 严格按到达顺序、一条一轮 |
| `router.debounceMs` / `router.debounceMaxMs` | `2000` / `8000` | 用户消息先等 2 秒再交给 router：期间同一个人接着发的合成一轮（每来一条重新计时，从第一条算起最多等 8 秒），撤回的不处理、改过的按新内容。/ 指令、表情、任务事件不等；`0` = 不等。等待期间先把常驻进程起好 |
| `router.persistent.enabled` | `true` | 每个群一个常驻的 router 进程（省掉每轮起进程、读会话的约 1 秒）。空闲 `idleMin`（10）分钟退出；崩溃、卡住（`stallSec` 120 秒没有输出）、超时会重启并接上原会话；连续失败 `maxFailures`（3）次后这个群退回每轮一个进程，`cooldownMin`（30）分钟后再试。`false` = 每轮一个进程 |
| `router.rotate.maxContextTokens` | `120000` | 会话上下文超过这个数就写一份摘要、换新会话（会话越长每轮越慢）。`0` = 不换 |
| `router.merge.enabled` / `router.merge.verify` | `true` / `{}` | `<merge>` 由系统合并；`verify` 是「项目目录 → 验证命令」，非快进合并推送前必须通过 |
| `worker.approval.auto` / `.judge` / `.model` / `.timeoutSec` | `true` / `true` / `haiku` / `30` | 确认处理层，见上面「子代理遇到没有预先放行的操作」 |
| `worker.progressDirect` / `worker.progressModel` | `true` / `haiku` | 进度由小模型直接判断并发到话题；`false` = 交给 router |
| `worker.digestDirect` | `true` | 概况由观察员直接发；`false` = 提给 router 决定 |

- 系统提示词、绑定项目的 CLAUDE.md / AGENTS.md、owner 的规则变了，下一轮就生效（常驻进程会自动重启；已有的会话也会用上新的提示词）。
- 用户说「bot 回得慢」时：先 `botproxy timing` 看是排队（waitMs）、起进程（firstMs）还是生成（genMs）慢；排队久多半是任务事件或很长的一轮占着，生成慢可以考虑把 `router.model` 换成更快的模型（换之前告诉用户：措辞和判断会略有变化）。
- 常驻进程每个活跃的群占约 150 MB 内存，空闲后自动退出。

## 省 token 相关的配置（`~/.config/botproxy/config.json`，改完 `restart`）

花费的大头在任务上（不是 router），而且主要花在最贵的模型和巨大的旧会话上。每一项都能单独退回原来的做法。

| 配置项 | 缺省 | 作用 / 退回旧做法 |
|---|---|---|
| `worker.models` | `{"read":"sonnet","write":"opus"}` | 任务按 mode 的缺省模型（只对 claude）。两个都设成 `""` = 不按 mode 选，退回 `claudeArgs` 里的 `--model` 或 claude 默认 |
| `worker.resumeCheck.maxContextTokens` | `100000` | 续接时旧会话上下文超过这个数就换新会话并带上上次的结果。`0` = 不看大小 |
| `worker.resumeCheck.maxIdleMin` | `60` | 离上次结束超过这么多分钟就换新会话。`0` = 不看空闲时间；两项都为 `0` = 总是接旧会话（旧做法） |
| `worker.resumeCheck.carryMaxChars` | `6000` | 换新会话时带过去的指令、结果每段最多多少字 |
| `worker.tokenTips` | `true` | 附加给任务的分工说明用省 token 的写法（子代理独立上下文 + 便宜模型、少贴整段输出）。`false` = 退回旧的分工说明 |

- 用户说某个任务「变笨了」时：看「▶ 开始」那行用的模型，只读任务是 sonnet；要更强的模型让 router 在任务上写 `model="opus"` 或 `model="fable"`，或把 `worker.models.read` 改掉。续接后「不记得之前的细节」多半是换了新会话（那行会写原因），需要时把阈值调大。

## 并发上限的配置（`~/.config/botproxy/config.json`，改完 `restart`）

| 配置项 | 缺省 | 作用 |
| --- | --- | --- |
| `worker.maxPerProject` | `10` | 同一项目（同一个 git 仓库或目录）同时运行的任务数；超过的排队 |
| `worker.maxConcurrent` | `50` | 所有项目合计同时运行的任务数；超过的排队 |
| `worker.maxQueued` | `50` | 排队最多几个（所有项目合计）；排满后新任务不启动，告诉 router |

- 旧版本 `init` 生成的配置文件里写着当时的缺省值（`maxConcurrent: 6`、`maxPerProject: 3`），配置文件里的值优先，新缺省值对它不生效。用户想用新的上限时，把这两项改成新值或从配置文件里删掉，再 `restart`（改之前告诉用户：同时跑的任务多了，机器负载和花费都会跟着涨）。
