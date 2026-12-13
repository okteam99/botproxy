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

export const DEFAULT_CONFIG = {
  feishu: {
    domain: 'feishu', // feishu（open.feishu.cn）| lark（open.larksuite.com）
    appId: '',
    appSecret: '',
    // 只有这些 open_id 的消息会被处理。留空时 bot 只回显发送者的 open_id，不执行任何东西。
    allowedOpenIds: [],
  },
  // 守护进程空闲时自己检查并升级到仓库远端的最新版本
  autoUpdate: { enabled: true, intervalMin: 10 },
  router: {
    model: '', // 空 = claude 默认模型
    timeoutSec: 300,
    ackAfterSec: 15, // 用户说话后超过这么久还没回复，给他那条消息点个表情表示在看；回复后撤掉
    // 大总管自己能用的工具：一两分钟内能做完的事它直接做，耗时的活才派任务。空数组 = 不给工具。
    // 这里没列的操作（rm、push、装依赖等）它做不了，会转成派任务或来问用户
// 大总管自己的工具：默认不设限（Bash 不带括号 = 任何命令）。它按规矩把耗时的、改代码的活派给任务，不可逆的操作先问 owner——是不做，不是不能做。
    // 想收紧就改成带范围的写法，比如 'Bash(git status:*)'。咨询群和非 owner 的轮次始终只用只读工具，不受这里影响。
    tools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'WebSearch', 'WebFetch', 'Bash'],
  },
  // 咨询群：别人（不是 owner）来问问题时，拉一个群把 owner 和提问人放进去，只做只读的排查与调研
  consult: {
    excludeProjects: [], // 不让咨询群碰的项目目录名（工作区下的一级目录）
  },
  worker: {
    // 任务的工作目录必须在这个目录之下
    workspaceRoot: '/workspace',
    defaultCwd: '/workspace',
    defaultEngine: 'claude', // claude | codex
    maxConcurrent: 6,
    maxPerProject: 3,
    // 改代码的任务（mode=write）在这里各建一个 git worktree
    worktreeRoot: '/workspace/.botproxy-worktrees',
    timeoutMin: 60,
    resultMaxChars: 6000,
    // 子任务遇到没有预先放行的操作时交给 router 决定；超过这个时间没有答复按拒绝处理
    approvalTimeoutMin: 30,
    // 任务运行多久后让 router 看一眼进度并决定要不要向用户汇报（分钟）；用完后按最后一个间隔重复。空数组 = 不汇报
    progressMin: [2, 5, 10],
    // 项目群里主动发「任务概况」的最短间隔（分钟）；只在情况有变化时发。0 = 不主动发
    digestMin: 5, // 每隔几分钟让 digestModel 看一眼要不要发任务概况；0 关闭
    digestModel: 'haiku',
    // 任务跑完后要用户确认才关闭。待关闭超过这么多小时还没关的，在任务概况里提醒一次；0 = 不提醒
    closeRemindHours: 24,
    // 后台查询小兵（router 的 <lookup>）：只读的 claude -p，不开话题、不算任务。
    lookup: {
      timeoutSec: 300, // 单次查询最长跑多久，超时会中止并告诉 router
      maxConcurrent: 4, // 同时最多跑几个查询（所有群合计），超出的不启动并告诉 router
      maxChain: 3, // 查询结果不够时 router 可以接着再查，最多连续追查几次
      model: '', // 空 = claude 默认模型
    },
    // 飞书那头没人能点「允许」，权限只能在这里预先放行。
    claudeArgs: [
      '--permission-mode', 'acceptEdits',
      '--allowedTools',
      'Read,Glob,Grep,Edit,Write,Agent,WebSearch,WebFetch,Bash(git status:*),Bash(git diff:*),Bash(git log:*),Bash(git show:*),Bash(git add:*),Bash(git commit:*),Bash(ls:*),Bash(cat:*),Bash(rg:*),Bash(grep:*),Bash(find:*),Bash(npm test:*),Bash(npm run:*),Bash(cargo test:*),Bash(cargo check:*)',
    ],
    codexArgs: ['--sandbox', 'workspace-write'],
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
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

export function log(...args) {
  console.log(new Date().toISOString(), ...args);
}
