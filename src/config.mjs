import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME = process.env.BOTPROXY_HOME || path.join(os.homedir(), '.config', 'botproxy');
export const paths = {
  config: path.join(HOME, 'config.json'),
  state: path.join(HOME, 'state.json'),
  pid: path.join(HOME, 'daemon.pid'),
  log: path.join(HOME, 'daemon.log'),
  routerCwd: path.join(HOME, 'router'),
  tasks: path.join(HOME, 'tasks'),
  socket: path.join(HOME, 'approve.sock'),
  version: path.join(HOME, 'daemon.version'),
};

/** 任务按 mode 的缺省模型、续接前检查旧会话的缺省值（配置文件里的 worker.models / worker.resumeCheck 覆盖它们）。 */
export const MODEL_DEFAULTS = { read: 'sonnet', write: 'opus' };
export const RESUME_CHECK_DEFAULTS = { maxContextTokens: 100000, maxIdleMin: 60, carryMaxChars: 6000, promptChangeMinContext: 30000 };
/** router 换会话的缺省值（配置文件里的 router.rotate 覆盖它们）。 */
export const ROTATE_DEFAULTS = { maxContextTokens: 120000, summaryTimeoutSec: 120, promptChangeMinContext: 30000, summaryModel: 'haiku' };

export const DEFAULT_CONFIG = {
  feishu: {
    domain: 'feishu', // feishu（open.feishu.cn）| lark（open.larksuite.com）
    appId: '',
    appSecret: '',
    // 第一个是 owner。留空时 bot 不执行任何东西：把本机的认领码（botproxy status）发给 bot 的人成为 owner，自动写到这里。
    allowedOpenIds: [],
  },
  // 守护进程空闲时自己检查并升级到仓库远端的最新版本
  autoUpdate: { enabled: true, intervalMin: 10 },
  router: {
    model: '', // 空 = claude 默认模型
    effort: '', // 思考力度（low / medium / high …），空 = claude 默认；调低能更快回话
    timeoutSec: 300,
    ackAfterSec: 15, // 用户说话后超过这么久还没回复，给他那条消息点个表情表示在看；回复后撤掉
    // 大总管自己的工具。缺省不给任何工具：它只负责和用户交互、编排任务，几秒内回话；
    // 要查的派 <lookup>，要改的派 <task>，合并用 <merge>。
    // 想退回「大总管自己动手」的旧做法，改成 ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'WebSearch', 'WebFetch', 'Bash']
    // （提示词会跟着换回旧的分工说明；咨询群此时用只读工具）。
    tools: [],
    timing: true, // 每一轮的耗时分解写进日志（turn-timing 开头的行）
    streamReplies: true, // 一个 <reply> 写完就立刻发给用户，不等整轮结束；false = 整轮结束后再发（并退回旧的进程调用方式）
    userFirst: true, // 用户消息排到还没开始处理的任务事件前面；false = 严格按到达顺序
    coalesce: true, // 正在处理一轮时用户连发的几条，下一轮合成一条输入一起处理；false = 一条一轮
    // 用户发来消息先等这么久（毫秒）再交给 router：期间同一个人在同一个群里接着发的合成一轮、每来一条重新计时，
    // 撤回的不处理，改过的按新内容处理。0 = 不等，立即处理。表情回应、/ 指令、任务与系统事件都不等
    debounceMs: 2000,
    debounceMaxMs: 8000, // 从第一条算起最多等这么久，一直有新消息也到点就处理
    // 常驻进程：每个群的 router 进程不退出，输入一条条喂进去，省掉每轮起进程和重读会话。
    persistent: {
      enabled: true, // false = 每轮起一个进程（旧做法）
      idleMin: 10, // 空闲这么久后退出常驻进程，下次用时再起
      maxFailures: 3, // 连续失败这么多次后，这个群退回「每轮起一个进程」
      cooldownMin: 30, // 退回之后隔这么久再试常驻方式
      stallSec: 120, // 一轮里连续这么久没有任何输出按卡死处理（只在大总管不带工具时检查）
    },
    // 会话过长会拖慢每一轮：上下文超过 maxContextTokens 后，后台生成摘要，下一轮换新会话并带上摘要。0 = 不换
    // bot 升级等原因让系统提示词、工具、模型这些会话前缀变了时，续接旧会话要把整段历史按新前缀重写一遍缓存：
    // 这时旧会话第一轮之后积累的上下文（不算固定前缀）超过 promptChangeMinContext 就不再续接，由 summaryModel（便宜的小模型）读旧会话记录的末尾写摘要，换新会话带上。0 = 不因此换
    rotate: { ...ROTATE_DEFAULTS },
    // <merge>：由系统脚本把任务分支合并进项目主目录（不经过模型）
    merge: {
      enabled: true, // false = 不认 <merge> 标签，提示词退回「派任务去合并」
      // 不是快进的合并要先通过验证命令才会推送。键是项目主目录的绝对路径，值是在那里执行的命令，如 { "/workspace/botproxy": "npm test" }
      verify: {},
      verifyTimeoutSec: 900,
      pushTimeoutSec: 120,
    },
  },
  // 咨询群：别人（不是 owner）来问问题时，拉一个群把 owner 和提问人放进去，只做只读的排查与调研
  consult: {
    excludeProjects: [], // 不让咨询群碰的项目目录名（工作区下的一级目录）
    // 提问人（不是 owner / 副 owner）起头的排查，缺省和 owner 交代的一样不限制命令。改成 true 则限制为只读：只能读文件和执行简单的查看命令
    guestReadOnly: false,
  },
  worker: {
    // 项目所在的根目录：新项目建在这里，相对路径按它算，私聊里列出它下面的目录。任务的工作目录不限于它之下（这台机器上存在的目录都行）
    workspaceRoot: '/workspace',
    defaultCwd: '/workspace',
    defaultEngine: 'claude', // claude | codex
    // 并发上限：全 bot 合计同时运行几个任务、同一项目同时运行几个。超过时任务进入排队，有名额时按先后顺序自动启动
    maxConcurrent: 100,
    maxPerProject: 20,
    maxQueued: 50, // 排队最多几个（全 bot 合计）；排满了新任务不启动，告诉 router
    // 改代码的任务（mode=write）在这里各建一个 git worktree
    worktreeRoot: '/workspace/.botproxy-worktrees',
    // 单个任务的总时长上限（分钟），到点终止；停下来等确认（botproxy ask）的时间不算在内。不能设成 0（会一启动就被终止）
    timeoutMin: 180,
    resultMaxChars: 6000,
    // 任务按用途选模型（只对 claude 引擎）。优先级：<task model="…"> > 这里按 mode 的缺省 > claudeArgs 里的 --model > claude 默认。
    // 空字符串 = 这一类不指定。想退回「所有任务同一个模型」，两个都设成 ''。续接任务没写 model 时沿用上次的模型。
    models: { ...MODEL_DEFAULTS },
    // 续接前检查旧会话（只对 claude 引擎）：旧会话上下文超过 maxContextTokens，或离上次结束超过 maxIdleMin 分钟（缓存已过期），
    // 就不接旧会话，开新会话并带上原任务的指令和上次的结果（最多 carryMaxChars 字）。0 = 不检查这一项；两个都为 0 = 旧做法
    // promptChangeMinContext：模型或影响提示缓存的启动参数和旧会话上次用的不一样了（续接要整段重写缓存），且旧会话上下文超过这么多时，同样换新会话。0 = 不检查
    resumeCheck: { ...RESUME_CHECK_DEFAULTS },
    // 附加给 claude 任务的省 token 做法：子代理用独立上下文和便宜模型、看文件和命令输出只取需要的部分。false = 退回旧的分工说明
    tokenTips: true,
    // 子任务的命令不做预先检查。需要确认的事（推送、发布、不可恢复的删除、读密钥文件、花钱、对外发消息、改线上配置）由子代理自己
    // 用 `botproxy ask` 提出，router 决定或去问用户；超过这个时间没有答复按拒绝处理
    approvalTimeoutMin: 30,
    // 任务运行多久后看一眼进度并决定要不要向用户汇报（分钟）；用完后按最后一个间隔重复。空数组 = 不汇报
    progressMin: [2, 5, 10],
    progressDirect: true, // 进度检查由小模型（progressModel）在队列外判断并直接发到任务话题；false = 交给 router 判断（旧做法）
    progressModel: 'haiku',
    // 任务停下来等用户确认时的提醒间隔（分钟）：等这么久提醒第一次，之后按后面的间隔；用完后按最后一个重复。空数组 = 不提醒。
    // 等确认期间观察员不把任务报成「卡住」；答复后重新计时。等确认的时间也不算进任务总时长（timeoutMin）。超过 approvalTimeoutMin 没答复按拒绝处理
    approvalRemindMin: [5, 10, 20],
    // 项目群里主动发「任务概况」的最短间隔（分钟）；只在情况有变化时发。0 = 不主动发
    digestMin: 5, // 每隔几分钟让 digestModel 看一眼要不要发任务概况；0 关闭
    digestModel: 'haiku',
    digestDirect: true, // 概况由观察员直接生成并发送；false = 观察员只提出来，由 router 决定发不发（旧做法）
    // 任务跑完后要用户确认才关闭。待关闭超过这么多小时还没关的，在任务概况里提醒一次；0 = 不提醒
    closeRemindHours: 24,
    // 后台查询小兵（router 的 <lookup>）：只读的 claude -p，不开话题、不算任务。
    lookup: {
      timeoutSec: 300, // 单次查询最长跑多久，超时会中止并告诉 router
      maxConcurrent: 4, // 同时最多跑几个查询（所有群合计），超出的不启动并告诉 router
      maxChain: 3, // 查询结果不够时 router 可以接着再查，最多连续追查几次
      model: '', // 空 = claude 默认模型
    },
    // 后台动手小兵（router 的 <run>）：完整权限的 claude -p，直接在指定目录里干活，不建 worktree、不开话题、不算任务。
    // 只有 owner / 副 owner 说话的那一轮能派。
    run: {
      timeoutSec: 900, // 单次执行最长跑多久，超时会中止并告诉 router
      maxConcurrent: 4, // 同时最多跑几个（所有群合计）
      model: '', // 空 = claude 默认模型
    },
    // 给子任务 claude 的额外启动参数。工具权限由 bot 统一定（owner / 副 owner 交代的任务整个放开，提问人起头的任务只读），
    // 这里写的 --permission-mode / --allowedTools / --permission-prompt-tool 会被忽略（旧配置文件里留着的也一样）。
    claudeArgs: [],
    // codex 任务的参数。缺省不加沙箱（danger-full-access）：bot 不额外限制，能做什么由这台机器的环境决定。
    // 想收紧就写成 ['--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true'] 之类；提问人起头的任务固定用 read-only 沙箱。
    // 续接（codex exec resume）不认 --sandbox，会自动换成 -c sandbox_mode=…；--profile / --cd / --add-dir 等 resume 不支持的参数续接时去掉。
    codexArgs: [],
  },
};

function merge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) out[k] = k in base ? merge(base[k], over[k]) : over[k];
  return out;
}

export function ensureHome() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.routerCwd, { recursive: true });
  fs.mkdirSync(paths.tasks, { recursive: true });
}

export function initConfig() {
  ensureHome();
  if (fs.existsSync(paths.config)) return false;
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.feishu.appId = process.env.FEISHU_APP_ID || '';
  cfg.feishu.appSecret = process.env.FEISHU_APP_SECRET || '';
  fs.writeFileSync(paths.config, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  return true;
}

export function loadConfig() {
  ensureHome();
  let user = {};
  if (fs.existsSync(paths.config)) user = JSON.parse(fs.readFileSync(paths.config, 'utf8'));
  const cfg = merge(DEFAULT_CONFIG, user);
  if (process.env.FEISHU_APP_ID) cfg.feishu.appId = process.env.FEISHU_APP_ID;
  if (process.env.FEISHU_APP_SECRET) cfg.feishu.appSecret = process.env.FEISHU_APP_SECRET;
  return cfg;
}

// 回复更早的通知时对不上任务（和回复普通消息一样处理）；bot 发出的消息记录（sent.mjs）只留 500 条，这里宽一些
export const MAX_NOTICES = 2000;

/** 很小的 JSON 状态文件：router 会话 id 与任务记录。 */
export class State {
  constructor(file = paths.state) {
    this.file = file;
    this.data = { sessions: {}, tasks: {}, bindings: {}, anchors: {}, inbox: [], pendingStarts: [], lookups: {}, digests: {}, seq: 0 };
    if (fs.existsSync(file)) {
      try { this.data = { ...this.data, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch { /* 损坏则从空开始 */ }
    }
  }
  save() {
    // 通知消息 → 任务的对照（notices）每发一条任务通知记一条，只留最近 MAX_NOTICES 条（旧的先丢）
    const notices = this.data.notices;
    if (notices) { const ids = Object.keys(notices); for (const id of ids.slice(0, Math.max(0, ids.length - MAX_NOTICES))) delete notices[id]; }
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

export function log(...args) {
  console.log(new Date().toISOString(), ...args);
}
