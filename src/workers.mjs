import { rulesBlock } from './memory.mjs';
import { processHistory } from './process-history.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverMcp, spawnWithMcp } from './worker-mcp.mjs';
import { paths, log, HOME, MODEL_DEFAULTS, RESUME_CHECK_DEFAULTS } from './config.mjs';
const BIN = fileURLToPath(new URL('../bin/botproxy.mjs', import.meta.url));
import { cleanMergedWorktree } from './merge.mjs';
import { checkMerge } from './merge-check.mjs';
import { repoInfo, createWorktree, summarize, removeWorktree } from './worktree.mjs';
import { prefixFingerprint, promptChangeMin } from './session-prefix.mjs';
import { isOpen, isActive, checkClose, migrateClosed, clearClosedWaiting } from './close.mjs';

/**
 * 查询小兵能用的工具。只读靠工具范围保证：没有 Edit / Write / NotebookEdit；Bash 不预先放行、也不接确认通道，
 * claude 在缺省权限模式下只自动执行它自己认定的只读命令，会改东西的命令没人能批准，直接被拒绝。
 */
export const LOOKUP_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Bash'];

/** 请求方断开期间到的答复留多久（毫秒）：过了就作废，再请求要重新问。 */
const UNCLAIMED_MS = 10 * 60_000;

// 这里只列内置工具，MCP 权限按每次启动时的实际连接单独追加。
export const OPEN_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Agent', 'Skill'];
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Agent'];

/** codex 任务的参数：旧配置里的缺省值（workspace-write 沙箱，连不了网、出不了工作区）按「没配」处理，换成不加沙箱。 */
export function openCodexArgs(args) {
  const a = args || [];
  const old = a.length === 2 && a[0] === '--sandbox' && a[1] === 'workspace-write';
  return !a.length || old ? ['--sandbox', 'danger-full-access'] : a;
}

// codex exec 有、codex exec resume 没有的参数（按 codex-cli 0.177 的 --help 核对）：带值的和不带值的
const RESUME_DROP_VALUE = ['--profile', '-p', '--cd', '-C', '--add-dir', '--local-provider', '--color'];
const RESUME_DROP_FLAG = ['--oss', '--approve-for-me', '--version', '-V'];

/**
 * 续接 codex 任务的参数：codex exec resume 不认 --sandbox / -s，换成等价的 -c sandbox_mode=…，
 * 让续接后的沙箱和新开任务时一致；resume 不支持、也没有等价写法的参数（--profile、--cd、--add-dir 等）去掉。
 */
export function resumeCodexArgs(args) {
  const a = args || [];
  const out = [];
  for (let i = 0; i < a.length; i++) {
    const arg = a[i];
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const value = () => (inline !== undefined ? inline : a[++i]);
    if (flag === '--sandbox' || flag === '-s') {
      const mode = value();
      if (mode) out.push('-c', `sandbox_mode=${JSON.stringify(mode)}`);
    } else if (RESUME_DROP_VALUE.includes(flag)) {
      value();
    } else if (!RESUME_DROP_FLAG.includes(flag)) {
      out.push(arg);
    }
  }
  return out;
}
const PERMISSION_FLAGS = ['--permission-mode', '--allowedTools', '--allowed-tools', '--permission-prompt-tool'];

/** 从 claude 参数里拿掉权限相关的参数（--flag x 与 --flag=x 两种写法）和 --dangerously-skip-permissions。 */
export function stripPermissionArgs(list = []) {
  const args = [];
  for (let i = 0; i < list.length; i++) {
    const a = String(list[i]);
    if (PERMISSION_FLAGS.includes(a)) { i++; continue; }
    if (PERMISSION_FLAGS.some((f) => a.startsWith(`${f}=`)) || a === '--dangerously-skip-permissions') continue;
    args.push(list[i]);
  }
  return args;
}

/**
 * 给子代理的确认规则：哪些事做之前要先请求确认、怎么请求。系统不再预先检查子代理的命令，全靠它自己判断、自己上报。
 * bin = botproxy.mjs 的路径；timeoutMs = 等答复时 Bash 调用要设的超时。
 */
export function askRules(bin, timeoutMs, configFile = paths.config) {
  return '\n\n[确认规则] 你的命令不会被预先检查，正常执行即可。下面这些事做之前必须先请求确认，等到答复再做：'
    + '推送到远端（git push 等）；发布或部署；删除自己工作区（worktree）以外的数据，或无法恢复的删除（包括带 --force 删有改动的 worktree）；'
    + `读真正的密钥文件（比如 ${configFile}、.env、私钥）；花钱；对外发消息；改线上或生产配置。`
    + `请求方式：执行 \`node ${bin} ask "要做什么、为什么"\`（说明里写清具体动的是什么：哪个仓库、分支、文件或地址；执行这条命令时把超时设为 ${timeoutMs} 毫秒）。`
    + '命令会一直等到有答复，输出「同意」或「拒绝」和原因。同意了才做，而且只做说明里写的那件事；被拒绝就换做法，或者停下来在结果里汇报。'
    + '等待中命令被中断（超时等）就原样再执行一次，会接着等同一个请求。其余的事直接做，不用请求确认。'
    + '项目自己的 CLAUDE.md / AGENTS.md 优先：它对上面某类操作有明确规定的（比如写明某个分支可以直接推送、测试环境可以直接部署），照项目的规定办，不用再请求确认；它有更严的限制或别的约束时也照它办。除此之外 bot 不限制你的工作环境，能做什么由这台机器决定。';
}

/** 后台查询（lookup）的缺省配置，可在配置文件的 worker.lookup 里改。 */
export const LOOKUP_DEFAULTS = { timeoutSec: 300, maxConcurrent: 4, maxChain: 3, model: '' };
/** 后台动手小兵（run）的缺省配置，可在配置文件的 worker.run 里改。 */
export const RUN_DEFAULTS = { timeoutSec: 900, maxConcurrent: 4, model: '' };
const RUN_NOTE = '\n\n[执行说明] 你是大总管派出的动手小兵：权限是完整的，可以读写文件、执行任何命令，直接在当前目录里干活（不是 worktree，改动立刻生效）。'
  + '只做指令里写的事，做完就停，不顺手扩大范围；成块的代码开发不属于这里。'
  + '指令里没有写明、但不可逆或对外可见的事（删除无法恢复的数据、git push、发布或部署、花钱、对外发消息、改线上或生产配置、读真正的密钥文件）不要做：停下来，在结果里说明想做什么、为什么，等确认后会再派。'
  + `你是 botproxy 守护进程的子进程，直接停止或重启它会把你自己一起杀掉、结果也报不回去。指令要求重启 bot 时这样做：先用 \`node ${BIN} status\` 确认没有任务在跑（有就不重启，照实汇报），`
  + `然后执行 \`setsid nohup sh -c 'sleep 15; node ${BIN} restart' >/dev/null 2>&1 &\` 安排一个脱离你的延时重启，接着立刻结束并汇报「已安排约 15 秒后重启」；不要等它、不要自己直接执行 restart 或 stop。`
  + '需要并行或分工时可以用自己的 subagent（Agent 工具）。项目根目录如果有 CLAUDE.md / AGENTS.md，按里面的约定做。'
  + '做完汇报：做了什么、结果如何、怎么验证的；没做成或只做了一半的照实说。';

// 附加给只读任务（新会话）的排查要求：查原因的活要查到根因、拿证据，走不通换途径，不把推测当结论
export const INVESTIGATE_NOTE = '\n\n[排查要求] 查原因的任务要查到根因并拿出证据，不是给出一个说得通的解释：'
  + '\n- 先列出可能的原因（包括指令没提到的，尤其是「我们自己这边出错」），逐个用数据证实或排除，不要只顺着指令给的方向找佐证。'
  + '\n- 没有记录不等于没有发生：表里没数据时往前一层查（访问日志、网关 / 负载均衡、上游的发送记录、应用报错），确认请求来没来、是不是入库前就被拒了。'
  + '\n- 关键结论用两个以上独立来源对上：上游和下游、请求日志和入库表；几处同时异常时先查它们的共同环节。'
  + '\n- 一个途径走不通（超时、没权限、日志过期）就换途径：收窄查询（资源类型、标签、时间窗）、换数据源，慢命令放后台等它跑完；不要停掉就写「查不了」，没核实的事（如「这里不记日志」）不能当事实写。'
  + '\n- 途中看到的异常（报错、对不上的数字）要么解释清楚，要么列为未解决，不能在结论里略掉。'
  + '\n- 汇报分开写：已证实的（附数字和所用的查询或命令）、仍是推测的、下一步该查什么。根因没查到就明说卡在哪一环，不要把「最可能」写成结论。';

// 附加给 claude 任务的分工说明。worker.tokenTips 打开时用省 token 的写法：子代理用独立上下文和便宜模型、看文件和输出只取需要的部分
const SPLIT_LEGACY = '\n\n[分工说明] 在这一个任务里把事情做完，不要建议另开任务。需要并行或分工时用你自己的 subagent（Agent 工具），并按活的难度给 subagent 选模型以节省成本：'
  + '跑测试、跑检查、核对结果、截图比对、查找文件、整理清单这类机械性的活用 haiku；'
  + '方案设计、架构取舍、核心实现、疑难排查、代码审查保持高级模型（不指定模型即沿用你自己的），不要降级。拿不准时不降级。';
export const SPLIT_TIPS = '\n\n[分工说明] 在这一个任务里把事情做完，不要建议另开任务。'
  + '查找文件、读代码摸情况、跑测试看结果这类活交给 subagent（Agent 工具）并写明 model：机械性的（跑测试、核对结果、查找文件、整理清单）用 haiku，要读懂代码的用 sonnet；让它只回报结论和关键位置（文件:行号），不贴原文。'
  + 'subagent_type 用 Explore、general-purpose 这类独立上下文的，不要用 fork（它带着你的整段上下文，很贵）。'
  + '方案取舍、核心实现、疑难排查、代码审查这类需要和你同等判断力的活才不写 model、沿用你的模型；拿不准时不降级。'
  + '\n[省 token] 看文件先用 grep / rg 定位，再按行号范围读（Read 带 offset / limit，或 sed -n 只取几十行），不要整文件 cat；'
  + '命令输出长的用 head / tail / grep 截取；git diff 先看 --stat 再看具体文件；测试输出只看失败的部分（如 2>&1 | tail -40，或 grep 失败的关键词）。';

/** 从 claude 参数里拿掉所有 --model（--model x 与 --model=x 两种写法）；model 是其中最后一个的值，没有为 ''。 */
export function stripModelArg(list = []) {
  const args = [];
  let model = '';
  for (let i = 0; i < list.length; i++) {
    const a = String(list[i]);
    if (a === '--model') { model = String(list[i + 1] ?? ''); i++; continue; }
    if (a.startsWith('--model=')) { model = a.slice('--model='.length); continue; }
    args.push(list[i]);
  }
  return { args, model };
}

/**
 * 任务用哪个模型（'' = claude 默认）。优先级：<task model> > 续接沿用上次的 > 按 mode 的缺省 > claudeArgs 里的 --model。
 * 改版前的任务没记模型：照旧接会话时它用的就是 claudeArgs 里的那个；换了新会话就按新任务选。
 */
export function chooseModel({ model, mode, prev, fresh, models, argModel = '' }) {
  if (model) return model;
  if (prev && typeof prev.model === 'string') return prev.model;
  if (prev && !fresh) return argModel;
  return { ...MODEL_DEFAULTS, ...(models || {}) }[mode] || argModel || '';
}

/** 换新会话的原因：续接时旧会话已经不在了（或坏了）。 */
const SESSION_LOST = '原会话接不上';

/** 一次调用的上下文大小：输入 + 读缓存 + 写缓存。 */
function contextOf(u) {
  if (!u) return 0;
  return (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
}

const STATUS_TEXT = { done: '完成', failed: '失败', timeout: '超时', cancelled: '被取消', lost: '中断' };

function readTaskFile(id, kind) {
  try { return fs.readFileSync(path.join(paths.tasks, `${id}.${kind}.txt`), 'utf8'); } catch { return ''; }
}

/** 把子进程的标准输出按行切开交给 onLine；flush 处理最后没有换行的一截。 */
function lineReader(onLine) {
  let pending = '';
  return {
    push(d) {
      pending += d;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const l of lines) if (l.trim()) onLine(l);
    },
    flush() { if (pending.trim()) onLine(pending); pending = ''; },
  };
}

/**
 * 引擎输出的一个事件里带的会话号，没有则为 ''。claude 的每个事件都带 session_id（第一个是 init）；
 * codex 只在开头的 thread.started 里给 thread_id（旧版是 session_configured 里的 session_id）。
 */
function sessionIdOf(eng, ev) {
  if (eng === 'claude') return ev.session_id || '';
  if (ev.type === 'thread.started') return ev.thread_id || '';
  return ev.msg?.type === 'session_configured' ? ev.msg.session_id || '' : '';
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * 续接时引擎一启动就退出，原因是不是「会话不存在或接不上」（按 claude 2.1.358、codex-cli 0.177.4 的实际表现，两者退出码都是 1）：
 * claude 的结果行带 startup_failure_reason = resume_target_not_found（旧版只有报错文字）；会话文件空了、坏了也是这个。
 * codex 只在标准错误里写 thread/resume failed 和原因：找不到会话文件、会话文件是空的或坏的、会话已归档。
 * 调用方要先确认这次还没开始干活：干活时执行的命令也可能输出同样的文字。
 */
export function resumeRejected(eng, final, stderr) {
  if (eng === 'claude') {
    return final?.startup_failure_reason === 'resume_target_not_found'
      || /No conversation found with session ID|--resume requires a valid session ID/.test([...(final?.errors || []), stderr].join('\n'));
  }
  return /^Error: thread\/resume: .*(no rollout found for (thread|conversation) id|failed to read session metadata|session \S+ is archived)/m.test(stderr);
}

/** 能暂停的倒计时：pause 停表，resume 从剩余时间接着计，到点调用一次 onFire；到点或 clear 之后再 resume 也不会启动。 */
export function countdown(ms, onFire) {
  let left = ms;
  let since = 0;
  let timer = null;
  let over = false;
  const pause = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    left = Math.max(0, left - (performance.now() - since));
  };
  const resume = () => {
    if (over || timer) return;
    since = performance.now();
    timer = setTimeout(() => { timer = null; over = true; onFire(); }, left);
  };
  const clear = () => { pause(); over = true; };
  resume();
  return { pause, resume, clear };
}

/** claude 流式输出里一次工具调用的简短描述，如「Read /a/b.mjs」。 */
function stepOf(b) {
  const i = b.input || {};
  const detail = String(i.command || i.file_path || i.pattern || i.description || i.query || i.url || '').replace(/\s+/g, ' ').slice(0, 80);
  return `${b.name}${detail ? ' ' + detail : ''}`;
}

/** 子任务：每个任务一个后台 `claude -p` 或 `codex exec` 进程。 */
export class Workers {
  constructor(cfg, state, onDone, onApproval, onProgress, onLookupDone) {
    this.onProgress = onProgress || (() => {});
    this.onLookupDone = onLookupDone || (() => {});
    this.lookups = new Map(); // 正在跑的后台查询：id -> { id, chatId, prompt, cwd, startedAt, steps }
    this.cfg = cfg.worker;
    this.cleanMerged = cfg.router?.merge?.cleanWorktree !== false;
    this.state = state;
    this.onDone = onDone;
    this.onApproval = onApproval;
    this.approvals = new Map(); // reqId -> { req, taskId, chatId, text, at, waiters, timer }
    this.unclaimed = new Map(); // 答复时请求方已经断开的：任务号 + 说明 -> 答复，同一个请求再来时直接给它
    this.answeredAt = new Map(); // 任务号 -> 最近一次确认请求答复（或超时）的时间：进度检查从这里重新算空闲
    this.procs = new Map(); // id -> child
    this.clocks = new Map(); // 任务号 -> 总时长倒计时（countdown）：等确认时暂停
    // 升级到「关闭要确认」之前就结束的任务一律视为已关闭，不冒出一批「待关闭」
    const legacy = migrateClosed(state);
    if (legacy) log(`close: ${legacy} task(s) that ended before the upgrade are treated as closed`);
    // 上次进程退出时还在跑的任务已经丢了：write 任务待关闭；只读任务没有可了结的东西，直接关闭（Pin 由 router 启动后取消）
    this.closedAtStart = [];
    for (const t of Object.values(state.data.tasks)) {
      if (t.status !== 'running') continue;
      t.status = 'lost'; t.endedAt = Date.now();
      if (t.mode === 'read') { t.closedAt = t.endedAt; t.closedBy = 'auto'; delete t.waiting; this.closedAtStart.push(t); }
    }
    // 以前关闭后又被设上的 waiting（关闭后那一轮回复以提问收尾、对已关闭任务的 <waiting>）：清掉，否则一直挂在「等你回复」里
    const stale = clearClosedWaiting(state);
    if (stale) log(`close: cleared leftover waiting on ${stale} closed task(s)`);
    state.save();
  }

  /** 子任务的确认请求（botproxy ask）经本机 unix socket 进来（目录权限 700，只有本用户能连）。 */
  listen() {
    fs.rmSync(paths.socket, { force: true });
    const server = http.createServer((req, res) => {
      let body = '';
      let waiting = null; // 这条连接在等的答复：连接先断了就不再给它
      res.on('close', () => { if (waiting && !res.writableEnded) waiting.drop(); });
      req.on('data', (d) => { body += d; });
      req.on('end', async () => {
        let answer = { allow: false, message: '请求无效' };
        try {
          const { taskId, text } = JSON.parse(body);
          const task = this.state.data.tasks[taskId];
          const say = String(text ?? '').trim();
          if (req.url !== '/ask') answer = { allow: false, message: '请求无效：不认识的地址' };
          else if (!task || task.status !== 'running') answer = { allow: false, message: '请求无效：只有运行中的任务才能请求确认' };
          else if (!say) answer = { allow: false, message: '请求无效：没有写要做什么、为什么' };
          else {
            waiting = this.requestApproval(task, say);
            answer = await waiting.promise;
            if (res.destroyed) this.keepAnswer(task.id, say.slice(0, 2000), answer); // 答复到了但连接刚断：留给它重试
          }
        } catch (e) { log('approval request error', e.message); }
        if (res.destroyed) return;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(answer));
      });
    });
    server.listen(paths.socket);
    this.server = server;
  }

  /**
   * 子代理自己提出的确认请求：text 是它写的说明（要做什么、为什么）。交给 router（onApproval）决定或去问用户。
   * 系统不检查子代理的命令，子代理不提就不会有请求。返回 { promise, drop }：promise 等到答复（{ allow, message }）；
   * drop 在请求方断开时调用——请求照旧留着，同一个任务用同样的说明再请求一次就接着等；这期间有了答复就记下来，再来时直接给它。
   */
  requestApproval(task, text) {
    text = String(text).slice(0, 2000);
    const key = `${task.id}\n${text}`;
    const done = this.unclaimed.get(key);
    this.unclaimed.delete(key);
    if (done && Date.now() - done.at < UNCLAIMED_MS) return { promise: Promise.resolve(done.answer), drop() {} };
    let a = [...this.approvals.values()].find((x) => x.taskId === task.id && x.text === text);
    if (!a) {
      // 请求号记在状态里接着编：重启后不会和重启前问过用户的请求号撞上
      const req = `r${this.state.data.reqSeq = (Number(this.state.data.reqSeq) || 0) + 1}`;
      this.state.save();
      a = { req, taskId: task.id, chatId: task.chatId, text, at: Date.now(), waiters: new Set() };
      a.timer = setTimeout(() => this.decide(req, false, '等待确认超时'), this.cfg.approvalTimeoutMin * 60_000);
      a.timer.unref?.();
      this.approvals.set(req, a);
      this.clocks.get(task.id)?.pause(); // 等确认的时间不算进任务总时长
      log(`task ${task.id} asks approval ${req}: ${text.slice(0, 200)}`);
      this.onApproval(task, a);
    }
    let waiter;
    const promise = new Promise((resolve) => { waiter = resolve; });
    a.waiters.add(waiter);
    return { promise, drop: () => a.waiters.delete(waiter) };
  }

  decide(req, allow, message, chatId) {
    const a = this.approvals.get(req);
    if (!a || (chatId && a.chatId !== chatId)) return null;
    this.approvals.delete(req);
    clearTimeout(a.timer);
    if (!this.waitingApproval(a.taskId)) this.clocks.get(a.taskId)?.resume(); // 同时等着的几条都有了结果才接着计时
    this.answeredAt.set(a.taskId, Date.now());
    log(`approval ${req} ${allow ? 'allowed' : 'denied'}`);
    const answer = { allow, message };
    if (a.waiters.size) for (const w of a.waiters) w(answer);
    else this.keepAnswer(a.taskId, a.text, answer); // 请求方断开了：留给它重试时取
    return a;
  }

  /** 答复没能交到请求方手里（它断开了）：留几分钟，同一个任务用同样的说明再请求时直接给它。 */
  keepAnswer(taskId, text, answer) {
    if (this.state.data.tasks[taskId]?.status !== 'running') return;
    this.unclaimed.set(`${taskId}\n${text}`, { answer, at: Date.now() });
  }

  /** 任务结束：它还没答复的确认请求作废（请求方已经不在了），留给它重试的答复也清掉。 */
  dropApprovals(taskId) {
    for (const a of [...this.approvals.values()]) {
      if (a.taskId !== taskId) continue;
      this.approvals.delete(a.req);
      clearTimeout(a.timer);
      for (const w of a.waiters) w({ allow: false, message: '任务已结束' });
    }
    for (const k of [...this.unclaimed.keys()]) if (k.startsWith(`${taskId}\n`)) this.unclaimed.delete(k);
  }

  markAsked(req) {
    const a = this.approvals.get(req);
    if (a) a.asked = true;
  }

  pendingApprovals(chatId) {
    return [...this.approvals.values()].filter((a) => a.chatId === chatId);
  }

  /** 任务有没有答复的确认请求（停下来是在等用户，不是卡住）。 */
  waitingApproval(taskId) {
    return [...this.approvals.values()].some((a) => a.taskId === taskId);
  }

  running(chatId) {
    return Object.values(this.state.data.tasks).filter((t) => t.status === 'running' && (!chatId || t.chatId === chatId));
  }

  /** 排队等名额的任务（全 bot 合计），按进入排队的先后。 */
  queued(chatId) {
    return Object.values(this.state.data.tasks).filter((t) => t.status === 'queued' && (!chatId || t.chatId === chatId))
      .sort((a, b) => (a.queuedAt || 0) - (b.queuedAt || 0));
  }

  /** 排在它前面的还有几个（全 bot 合计）。 */
  queueAhead(task) {
    const i = this.queued().indexOf(task);
    return i < 0 ? 0 : i;
  }

  /** 这个项目现在还能不能再启动一个任务：能就返回 ''，不能返回原因（给用户和 router 看）。 */
  limitReason(projectKey, directDir) {
    const run = this.running();
    if (run.length >= this.cfg.maxConcurrent) return `所有项目同时运行的任务已达上限 ${this.cfg.maxConcurrent} 个`;
    if (run.filter((t) => t.projectKey === projectKey).length >= this.cfg.maxPerProject) return `项目 ${projectKey} 同时运行的任务已达上限 ${this.cfg.maxPerProject} 个`;
    if (directDir && run.some((t) => t.directDir === directDir)) return `目录 ${directDir} 已有任务在直接修改文件`;
    return '';
  }

  /** 给 router 看的任务：最近 n 个，加上更早但还没了结的（在跑的、排队的、待关闭的）。已关闭的随着新任务变多自然淡出。 */
  recent(chatId, n = 8) {
    const all = Object.values(this.state.data.tasks).filter((t) => t.chatId === chatId);
    const tail = new Set(all.slice(-n));
    return all.filter((t) => tail.has(t) || isActive(t) || isOpen(t)).slice(-(n + 20));
  }

  /** 直接指定了 botproxy 的 worktree 时，和创建它的任务使用同一份项目规范。 */
  ownerRules(dir, chatId) {
    if (this.cfg.worktreeRoot && dir.startsWith(path.resolve(this.cfg.worktreeRoot) + path.sep)) {
      const task = Object.values(this.state.data.tasks).find(t => !t.worktreeRemoved && t.worktree
        && (dir === t.worktree.path || dir.startsWith(t.worktree.path + path.sep)));
      if (task) dir = task.project || task.worktree.repo;
    }
    return rulesBlock(this.state, dir, chatId);
  }

  /** 任务的工作目录：bot 不限定范围（这台机器上存在的目录都行），相对路径按工作区根目录算。 */
  resolveCwd(cwd) {
    const root = path.resolve(this.cfg.workspaceRoot);
    const abs = path.resolve(root, cwd || this.cfg.defaultCwd);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`工作目录不存在：${abs}`);
    return abs;
  }

  /**
   * 返回任务记录；参数不合法时抛错。mode: write（默认，git 仓库里会建 worktree）| read（只读，在原目录跑）。
   * 超过并发上限（worker.maxConcurrent / maxPerProject）时不启动，而是记为排队（status = queued）返回，
   * 有名额时由 drainQueue 按先后顺序启动；排队也排满了（worker.maxQueued）才抛错。queued：从排队里启动时传排队的那条记录。
   */
  start({ chatId, prompt, cwd, engine, title, resume, mode, owner, slug, model, locked = false, queued = null }) {
    let prev = null;
    if (resume) {
      prev = this.state.data.tasks[resume];
      if (!prev || prev.chatId !== chatId) throw new Error(`找不到可续接的任务 ${resume}`);
      if (prev.status === 'running') throw new Error(`任务 ${resume} 还在运行`);
      if (prev.status === 'queued') throw new Error(`任务 ${resume} 还在排队，还没开始`);
    }
    const eng = prev ? prev.engine : (engine || this.cfg.defaultEngine);
    if (eng !== 'claude' && eng !== 'codex') throw new Error(`不支持的引擎：${eng}`);
    const taskMode = prev ? prev.mode : (mode === 'read' ? 'read' : 'write');
    // locked：提问人（不是 owner / 副 owner）起头的任务，只读、工具受限。其余任务 bot 不加限制，能做什么由这台机器的环境决定
    const lock = Boolean(prev ? prev.locked : (queued ? queued.locked : locked));
    const project = prev ? prev.project : this.resolveCwd(cwd);
    const repo = repoInfo(project);
    const projectKey = repo ? repo.root : project;
    // 续接沿用上次的工作区。排队期间仓库可能有了首次提交，启动时再判断是否直接改。
    const direct = taskMode === 'write' && !(prev ? prev.worktree : repo);
    const directDir = direct ? fs.realpathSync(prev?.cwd || project) : undefined;
    const full = this.limitReason(projectKey, directDir);
    if (queued && full) return queued;

    // 任务号用 router 起的英文短名（也是分支名）；续接的任务沿用原名加序号。从排队里启动的沿用排队时定下的任务号
    const base = queued ? queued.slug : prev ? (prev.slug || prev.id) : (slug || `task-${++this.state.data.seq}`);
    let id = queued ? queued.id : base;
    if (!queued) for (let i = 2; this.state.data.tasks[id]; i++) id = `${base}-${i}`;
    if (full) return this.enqueueTask({ id, slug: base, chatId, owner: owner || prev?.owner || '', title, prompt, model, engine: eng, mode: taskMode, locked: lock, project, projectKey, resume }, full);
    let dir = project;
    let worktree = prev?.worktree;
    if (prev) {
      dir = prev.cwd;
      // 上次的 worktree 因为没有改动已被清掉：在原路径重建，续接的会话才找得到自己的目录
      if (worktree && !fs.existsSync(worktree.path) && repo) {
        const wt = createWorktree({ repo: repo.root, rel: repo.rel, worktreeRoot: this.cfg.worktreeRoot, id, reusePath: worktree.path });
        worktree = { repo: wt.repo, path: wt.path, branch: wt.branch, base: wt.base };
      }
    } else if (taskMode === 'write' && repo) {
      const wt = createWorktree({ repo: repo.root, rel: repo.rel, worktreeRoot: this.cfg.worktreeRoot, id });
      worktree = { repo: wt.repo, path: wt.path, branch: wt.branch, base: wt.base };
      dir = wt.runDir;
    }
    // 状态里只存开头。进度检查从指令原文取授权与约束，不带后面附加的通用说明。
    const ask = String(prompt).replace(/\s+/g, ' ').slice(0, 600);
    const instruction = String(prompt); // router 给的指令原文，记下来供以后换新会话续接时交接
    // 续接前看旧会话：太大、空闲太久，或会话前缀（模型、启动参数）变了且旧会话不小，就不接，开新会话并在指令前面带上交接内容
    const argModel = stripModelArg(this.cfg.claudeArgs).model;
    const resumeFp = prev && eng === 'claude' ? this.prefixFp(chooseModel({ model, mode: taskMode, prev, fresh: false, models: this.cfg.models, argModel }), taskMode, lock) : '';
    // 上一次没留下会话（刚起来就中断、被重启打断）：不算失败，开新会话带上交接内容接着做
    // codex 遇到不是 UUID 的会话号不报错，会自己开一个没有上下文的新会话：在这里拦下，由我们开，交接内容才不会丢
    const badId = Boolean(prev?.sessionId) && eng === 'codex' && !UUID.test(prev.sessionId);
    const freshReason = prev && !prev.sessionId ? '上一次没有留下可续接的会话' : badId ? SESSION_LOST : prev && eng === 'claude' ? this.resumeCheck(prev, Date.now(), resumeFp) : '';
    if (freshReason && prev.prefixFp && resumeFp && prev.prefixFp !== resumeFp) log(`task ${prev.id} session prefix changed (${prev.prefixFp} -> ${resumeFp}), old session ~${prev.contextTokens || 0} tokens`);
    if (eng !== 'claude' && model) log(`task model "${model}" ignored: engine ${eng}`);
    // project 是建 worktree 前的实际目录；续接时也沿用原项目，与群当前绑定无关。
    const ownerRules = this.ownerRules(worktree ? project || worktree.repo : dir, chatId);
    /** 交给子进程的完整指令。newSession：开新会话（续接时前面带上交接内容），否则是接着旧会话说。 */
    const fullPrompt = (newSession) => {
      let prompt = (prev && newSession ? this.carryOver(prev, { dir, worktree }) : '') + instruction;
      if (worktree && newSession) {
        prompt += `\n\n[工作区说明] 你在一个独立的 git worktree 里工作：${worktree.path}，分支 ${worktree.branch}（从主目录 ${worktree.repo} 当时的 HEAD 建出，不含主目录里没提交的改动）。`
          + '只在这个目录里改动；完成后把改动提交到这个分支。不要自行 push（指令明确要求推送时，按确认规则先请求确认），不要切换分支，不要修改主目录或别的 worktree。';
      } else if (direct && newSession) {
        prompt += '\n\n[工作区说明] 你在原目录直接改，改动立刻生效。没有独立分支，也不用提交。不要动和任务无关的文件。';
      } else if (taskMode === 'read' && newSession) {
        prompt += lock
          ? '\n\n[工作区说明] 这是只读任务：可以读文件、执行查询类命令，不要修改任何文件。'
          : '\n\n[工作区说明] 这是查看 / 排查类的任务，直接在项目目录里跑，没有独立的工作区和分支。你的权限没有被限制（这台机器上能执行的命令都能执行），但目的是查清楚并给出结论：不要改项目里的文件；指令明确要求的操作除外。';
        prompt += INVESTIGATE_NOTE;
      }
      prompt += '\n\n[图片说明] 产出本身是图片（logo、截图、图表）时，在结果里写出每张图片的绝对路径和它是什么，大总管会把图直接发给用户；不用为了看图另起预览。';
      {
        // 用户在飞书里，看不到本机地址：要给他看页面、设计稿时发临时公网地址
        prompt += `\n\n[预览规则] 做出了需要用户亲眼看的东西（网页、设计稿、可交互的原型、生成的 HTML 报告）时，不要给 localhost / 127.0.0.1 这类本机地址，用户打不开。执行 \`node ${BIN} preview <本机端口，或目录，或单个 HTML 文件> [分钟]\` 生成一个临时公网地址，把它输出的地址和有效期写进你的结果里。有效期默认 15 分钟，到时自动关闭；用户明确要更久时才加长（最多 120）。这个地址谁拿到都能打开，所以只预览要给用户看的那个页面或目录，不要把含密钥、凭据、内部数据的目录或服务暴露出去。`;
      }
      prompt += askRules(BIN, this.askTimeoutMs);
      prompt += ownerRules;
      if (eng === 'claude') prompt += this.cfg.tokenTips === false ? SPLIT_LEGACY : SPLIT_TIPS;
      return prompt;
    };

    // 从排队里启动：沿用排队的那条记录（话题、Pin 都已经挂在它上面）
    const task = Object.assign(queued || {}, { id, slug: base, chatId, owner: owner || prev?.owner || '', title, ask, engine: eng, mode: taskMode, locked: lock, project, projectKey, cwd: dir, worktree, status: 'running', startedAt: Date.now(), resumeOf: resume || undefined });
    delete task.pending;
    /** 记下这次用的模型（claude）和会话前缀的指纹（下次续接时和它比）。 */
    const noteModel = (fresh) => {
      if (eng !== 'claude') return;
      task.model = chooseModel({ model, mode: taskMode, prev, fresh, models: this.cfg.models, argModel });
      task.prefixFp = this.prefixFp(task.model, taskMode, lock);
    };
    // 接着旧会话时先记上它的会话号：还没输出就中断了也能再接（codex 续接时的输出里没有会话号，续接后会话号不变）
    if (prev && !freshReason) Object.assign(task, { sessionId: prev.sessionId, contextTokens: prev.contextTokens });
    if (directDir) task.directDir = directDir;
    noteModel(!!freshReason);
    if (badId) this.forgetSession(prev.sessionId);
    if (freshReason) task.freshReason = freshReason;
    this.state.data.tasks[id] = task;
    try { fs.writeFileSync(path.join(paths.tasks, `${id}.prompt.txt`), instruction); } catch (e) { log(`task ${id} prompt not saved: ${e.message}`); }
    // 续接：这件事回到进行中，由新的这一次接手；原来那次不再单独等关闭
    const tookOver = Boolean(prev && !prev.closedAt);
    if (tookOver) this.markClosed(prev, 'resumed', [], { quiet: true });
    // 这一次根本没起来、或被用户取消：原来那次回到待关闭（它的遗留不能跟着消失，话题的 Pin 也就留着）
    const giveBack = () => { if (tookOver && prev.closedBy === 'resumed') { delete prev.closedAt; delete prev.closedBy; } };
    this.state.save();

    const outFile = path.join(paths.tasks, `${id}.out`);
    /** 启动参数：sid = 接着哪个会话，空 = 开新会话。 */
    const argsFor = (sid) => {
      // --model 只出现一次：claudeArgs 里原有的拿掉，按上面选出的模型放一个
      if (eng === 'claude') return ['-p', '--output-format', 'stream-json', '--verbose', ...this.prefixArgs(task.model, taskMode, lock), ...(sid ? ['--resume', sid] : [])];
      const codexArgs = lock ? ['--sandbox', 'read-only'] : openCodexArgs(this.cfg.codexArgs);
      return sid
        ? ['exec', 'resume', sid, '--skip-git-repo-check', '-o', outFile, ...resumeCodexArgs(codexArgs), '-']
        : ['exec', '--skip-git-repo-check', '--json', '-o', outFile, ...codexArgs, '-'];
    };

    const fresh = []; // 上次进度检查之后的新动作
    const processes = processHistory();
    let lastEventAt = Date.now();
    // 会话号一出现就落盘：之后超时、被取消、异常退出或 bot 重启，都能接上这个会话。后面的事件（含最后的 result 行）不一样时以后面的为准
    const noteSession = (sid) => {
      if (!sid || sid === task.sessionId) return;
      task.sessionId = sid;
      this.state.save();
    };
    const clock = countdown(this.cfg.timeoutMin * 60_000, () => {
      task.timedOut = true;
      this.kill(id);
    });
    this.clocks.set(id, clock);
    const stopClock = () => { clock.clear(); this.clocks.delete(id); };

    // 进度检查：到点把新动作交给 router，由它判断值不值得向用户汇报
    const gaps = this.cfg.progressMin || [];
    let checkNo = 0;
    let progressTimer = null;
    const scheduleCheck = () => {
      if (!gaps.length || eng !== 'claude') return;
      const min = gaps[Math.min(checkNo, gaps.length - 1)];
      checkNo++;
      progressTimer = setTimeout(() => {
        if (task.status !== 'running') return;
        // 在等用户确认：停着是在等答复，不是卡住，这期间不做进度检查（新动作留到答复之后一起看）；
        // 等确认的提醒由守护进程按 worker.approvalRemindMin 发。答复之后从答复时刻重新算空闲
        if (this.waitingApproval(id)) { scheduleCheck(); return; }
        const idleMin = Math.round((Date.now() - Math.max(lastEventAt, this.answeredAt.get(id) || 0)) / 60_000);
        // 没有新动作也不算久：不打扰 router；很久没动静才报一次可能卡住
        if (fresh.length || idleMin >= 10) {
          this.onProgress(task, { entries: fresh.splice(0), idleMin, stepCount: task.stepCount || 0,
            instruction, ownerRules, processes: processes.recent() });
        }
        scheduleCheck();
      }, min * 60_000);
    };
    scheduleCheck();

    /** 起一个进程跑这个任务。sid = 接着哪个会话，空 = 开新会话。 */
    const attempt = (sid) => {
      let stderr = '';
      let final = null; // claude 流式输出里的 result 行
      let began = false; // 引擎已经起来、开始干活了：之后再失败都不重试，免得重复做过的操作
      const onLine = (line) => {
        let ev;
        try { ev = JSON.parse(line); } catch { return; }
        if (!ev) return;
        if (eng === 'claude' && (ev.type === 'assistant' || ev.subtype === 'init')) began = true;
        // 没起来就报错的结果行里，会话号可能是临时编的、并不存在：不记
        if (began || !(ev.type === 'result' && ev.is_error)) noteSession(sessionIdOf(eng, ev));
        if (eng !== 'claude') return;
        if (ev.type === 'result') { final = ev; return; }
        if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
          for (const b of ev.message.content) processes.result(b);
          return;
        }
        if (ev.type !== 'assistant') return;
        // 主会话最后一次调用的上下文大小（子代理的消息带 parent_tool_use_id，不算）：下次续接时据此决定接不接旧会话。
        // 随时记着，被打断的任务也有；这次没量到就沿用接上的那个会话的
        if (!ev.parent_tool_use_id) task.contextTokens = contextOf(ev.message?.usage) || task.contextTokens;
        for (const b of ev.message?.content || []) {
          // 子代理中途说的话（它对自己进展的描述）和动作都记下来，供进度汇报用
          if (b.type === 'text' && b.text?.trim()) { fresh.push(`说：${b.text.trim().replace(/\s+/g, ' ').slice(0, 300)}`); lastEventAt = Date.now(); }
          if (b.type !== 'tool_use') continue;
          processes.use(b);
          const step = stepOf(b);
          task.steps = [...(task.steps || []), step].slice(-3);
          task.stepCount = (task.stepCount || 0) + 1;
          fresh.push(`做：${step}`);
          if (fresh.length > 40) fresh.splice(0, fresh.length - 40);
          lastEventAt = Date.now();
        }
      };
      const reader = lineReader(onLine);
      // codex 续接时不带 --json，输出的是最终消息的正文，不能当事件读
      const hasEvents = eng === 'claude' || !sid;
      const onData = (d) => { if (hasEvents) reader.push(d); else began = true; };
      const onErrorData = (d) => {
        stderr += d;
        if (eng === 'codex' && stderr.includes('session id: ')) began = true; // codex 接上会话后先在标准错误里打印会话信息，再开始干活
        stderr = stderr.slice(-4000);
      };

      let finished = false;
      const finish = async (code, err) => {
        if (finished) return;
        finished = true;
        reader.flush();
        if (sid && !err && !began && (code || final?.is_error) && resumeRejected(eng, final, stderr)) {
          this.forgetSession(sid);
          // 还是同一个任务：名额、总时长计时、话题都照旧，也不报失败。新会话的进程当场起不来时才往下走，按没有启动收尾
          if (!task.cancelled && !task.timedOut && !this.stopped) {
            try { return restart(); } catch (e) { err = e; }
          }
        }
        stopClock();
        clearTimeout(progressTimer);
        this.procs.delete(id);
        this.dropApprovals(id);
        task.endedAt = Date.now();
        let result = '';
        if (eng === 'claude') {
          if (final) {
            result = final.result || '';
            if (final.is_error) code = code || 1;
          } else if (!code) code = 1; // 没有 result 行就不算成功
        } else {
          try { result = fs.readFileSync(outFile, 'utf8'); } catch { /* 没写出最终消息 */ }
        }
        // 等待上游检查时仍算运行中，防止另一个请求提前关闭或复用这个 worktree。
        const note = worktree ? await this.worktreeNote(task) : '';
        if (task.cancelled) task.status = 'cancelled';
        else if (task.timedOut) task.status = 'timeout';
        else task.status = code === 0 && !err ? 'done' : 'failed';
        if (task.status !== 'done' && !result) result = err ? String(err.message || err) : stderr.trim();
        // 子进程没能起来（找不到命令等）：router 转述时要说清楚这件事根本没开始
        if (err && !task.stepCount && !task.cancelled) task.startError = String(err.message || err);
        const max = this.cfg.resultMaxChars;
        if (result.length > max) result = result.slice(0, max) + `\n…（已截断，共 ${result.length} 字）`;
        result += note;
        // 用户自己取消的任务、进程根本没起来的任务不需要再确认，直接关闭
        // 没起来、或被用户取消：原来那次回到待关闭（它没合并的分支等遗留不能跟着消失）；先还回去，关闭时 Pin 才不会被取消
        if (task.startError || task.status === 'cancelled') giveBack();
        if (task.status === 'cancelled' || task.startError) this.markClosed(task, 'auto');
        fs.writeFileSync(path.join(paths.tasks, `${id}.result.txt`), result);
        this.state.save();
        log(`task ${id} ${task.status} (${eng}, ${Math.round((task.endedAt - task.startedAt) / 1000)}s)`);
        this.onDone(task, result);
        this.drainQueue(); // 空出一个名额：排队的任务接着启动
      };
      try {
        this.launch({ id, cmd: eng, args: argsFor(sid), cwd: dir, env: this.taskEnv(id), readOnly: lock, input: fullPrompt(!sid),
          onData, onStderr: onErrorData, finish });
      } catch (e) {
        finished = true;
        throw e;
      }
    };
    /** 旧会话接不上：带上交接内容开新会话，从头做这次的指令。新会话不再是续接，所以最多重来这一次。 */
    const restart = () => {
      log(`task ${id} cannot resume ${prev.id}: session not found or unreadable, starting a new session`);
      task.freshReason = SESSION_LOST;
      noteModel(true);
      this.state.save();
      attempt('');
      try { this.onSessionLost?.(task); } catch (e) { log('session-lost notify error', e.message); }
    };
    try {
      attempt(prev && !freshReason ? prev.sessionId : '');
    } catch (e) {
      stopClock();
      clearTimeout(progressTimer);
      // 参数错误仍在返回任务、发出开始消息之前报告。
      Object.assign(task, { status: 'failed', endedAt: Date.now(), startError: e.message });
      giveBack();
      this.markClosed(task, 'auto', [], { quiet: true });
      throw e;
    }

    log(`task ${id} started (${eng}${task.model ? `, ${task.model}` : ''}) cwd=${dir} title=${title}`);
    if (freshReason) log(`task ${id} resumes ${prev.id} in a new session: ${freshReason}`);
    return task;
  }

  /**
   * 超过并发上限：记一条排队的任务（任务号这时就定下，话题、Pin、取消都按它来），有名额时由 drainQueue 启动。
   * 启动要用的指令和模型记在 pending 里（落盘，bot 重启后照样排着）。排队也排满了就抛错，由调用方告诉 router。
   */
  enqueueTask({ id, slug, chatId, owner, title, prompt, model, engine, mode, project, projectKey, resume }, reason) {
    const max = this.cfg.maxQueued ?? 50;
    const waiting = this.queued().length;
    if (waiting >= max) throw new Error(`${reason}，排队的任务也已满 ${max} 个`);
    const task = {
      id, slug, chatId, owner, title, ask: String(prompt).replace(/\s+/g, ' ').slice(0, 600), engine, mode, project, projectKey,
      status: 'queued', queuedAt: Date.now(), queueReason: reason, resumeOf: resume || undefined, pending: { prompt: String(prompt), model: model || '' },
    };
    this.state.data.tasks[id] = task;
    this.state.save();
    log(`task ${id} queued (${waiting} ahead): ${reason}`);
    return task;
  }

  /** 有名额就按排队先后启动：全 bot 满了就停；某个项目满了只跳过这个项目的，后面别的项目的照常启动。 */
  drainQueue() {
    if (this.stopped || this.draining) return;
    this.draining = true;
    try {
      for (const t of this.queued()) {
        if (this.running().length >= this.cfg.maxConcurrent) break;
        if (this.limitReason(t.projectKey)) continue; // 项目已满时跳过 git 探测，直接改的目录限制由 start 检查
        this.launchQueued(t);
      }
    } finally { this.draining = false; }
  }

  /** 启动一个排队的任务；起不来（目录没了、建 worktree 失败、进程起不来……）就记为没有启动并关闭，告诉 router。 */
  launchQueued(t) {
    const waitedMs = Date.now() - (t.queuedAt || Date.now());
    const p = t.pending || {};
    try {
      this.start({ chatId: t.chatId, prompt: p.prompt || t.ask || '', cwd: t.project, engine: t.engine, title: t.title, resume: t.resumeOf, mode: t.mode, owner: t.owner, model: p.model, queued: t });
      if (t.status === 'queued') return;
    } catch (e) {
      log(`task ${t.id} failed to start from the queue: ${e.message}`);
      Object.assign(t, { status: 'failed', endedAt: Date.now(), startError: e.message });
      delete t.pending;
      this.markClosed(t, 'auto'); // 什么都没做，不用等关闭；Pin 随之取消
      this.state.save();
      try { this.onStartFailed?.(t, e.message, waitedMs); } catch (err) { log('start-failed notify error', err.message); }
      return;
    }
    try { this.onQueueStart?.(t, waitedMs); } catch (err) { log('queue-start notify error', err.message); }
  }

  /**
   * 续接前看旧会话：上下文太大、离上次结束太久，或会话前缀的指纹（fp，见 prefixFp）和旧会话记下的不一样且旧会话已经不小，
   * 返回原因（换新会话）；否则返回 ''（照旧接上）。上下文大小没记录的按未知，只看空闲时间；旧会话没记指纹（改版前的）不比。
   */
  resumeCheck(prev, now = Date.now(), fp = '') {
    const rc = { ...RESUME_CHECK_DEFAULTS, ...(this.cfg.resumeCheck || {}) };
    const maxTok = Number(rc.maxContextTokens) || 0;
    const maxIdle = Number(rc.maxIdleMin) || 0;
    const minFp = promptChangeMin(rc, RESUME_CHECK_DEFAULTS.promptChangeMinContext);
    const why = [];
    if (maxTok > 0 && prev.contextTokens > maxTok) why.push(`旧会话过大（约 ${Math.round(prev.contextTokens / 1000)}k token，上限 ${Math.round(maxTok / 1000)}k）`);
    const idle = prev.endedAt ? now - prev.endedAt : 0;
    if (maxIdle > 0 && idle > maxIdle * 60_000) why.push(`旧会话空闲过久（${Math.round(idle / 60_000)} 分钟，上限 ${maxIdle} 分钟）`);
    if (minFp > 0 && fp && prev.prefixFp && prev.prefixFp !== fp && prev.contextTokens > minFp) {
      why.push(`模型或启动参数和旧会话上次用的不一样了（旧会话约 ${Math.round(prev.contextTokens / 1000)}k token，接着用要整段重写缓存）`);
    }
    return why.join('、');
  }

  /**
   * 子任务启动参数里影响提示缓存前缀的部分：claudeArgs（去掉 --model 和权限相关的参数）、模型、可访问的目录、权限模式、只读任务禁用的工具。--model 只出现一次。
   * bot 这一层不加限制：owner / 副 owner 交代的任务（不管 mode 是 read 还是 write）工具权限全部放开（OPEN_TOOLS 整个放行），能做什么由这台机器的环境决定（系统账号的权限、网络、已登录的凭据、claude / codex 自己的设置）。
   * mode 只决定要不要建独立的 worktree 和分支。locked（配置 consult.guestReadOnly 打开时，提问人起头的任务）才是只读、工具受限。
   * 改代码的任务工具权限全部放开（OPEN_TOOLS 整个放行）：系统不预先检查子代理的命令，需要确认的事由子代理自己用 botproxy ask 提出。
   * 不用 bypassPermissions：claude 不让 root 用它，而 bot 常以 root 运行。
   * 只读任务（咨询群里别人触发的任务也都是只读）和查询小兵一样靠工具范围保证只读：没有写文件的工具，Bash 不整个放行，
   * claude 只执行它自己认定只读的命令；另外放行 botproxy ask / preview 这两条规定动作。
   */
  prefixArgs(taskModel, taskMode, locked = false) {
    const args = stripPermissionArgs(stripModelArg(this.cfg.claudeArgs).args);
    if (taskModel) args.push('--model', taskModel);
    args.push('--add-dir', path.join(HOME, 'files')); // 用户发来的图片和文件
    if (locked) {
      args.push('--permission-mode', 'default', '--allowedTools', [...READ_TOOLS, `Bash(node ${BIN} ask:*)`, `Bash(node ${BIN} preview:*)`].join(','),
        '--disallowedTools', 'Edit,Write,NotebookEdit');
    } else {
      args.push('--permission-mode', 'acceptEdits', '--allowedTools', OPEN_TOOLS.join(','));
    }
    return args;
  }

  /**
   * 子任务会话前缀的指纹：只比较固定参数，MCP 实时连接状态会波动，不据此切断续接。
   * 任务号、会话参数、node 的路径每次都可能不同但不进前缀，不算；系统提示词是 claude 自带的、不由 bot 传入（新版 claude 续接时沿用会话第一轮记下的），也不算。
   */
  prefixFp(taskModel, taskMode, locked = false) {
    return prefixFingerprint(this.prefixArgs(taskModel, taskMode, locked));
  }

  /** 等确认答复时 Bash 调用要设的超时：比确认请求自己的超时（approvalTimeoutMin）多留 5 分钟。 */
  get askTimeoutMs() { return (this.cfg.approvalTimeoutMin + 5) * 60_000; }

  /** 子任务进程的环境变量：botproxy ask 靠它们找到本进程（listen）和自己的任务号；Bash 的超时上限放宽到等得到答复。 */
  taskEnv(id) {
    return { ...process.env, BOTPROXY_SOCKET: paths.socket, BOTPROXY_TASK_ID: id, BASH_MAX_TIMEOUT_MS: String(this.askTimeoutMs) };
  }

  /** 换新会话续接时放在指令前面的交接内容：原任务的标题和最初的指令、上一次的指令和结果、分支和 worktree。每段最多 carryMaxChars 字。 */
  carryOver(prev, { dir, worktree }) {
    const max = Number({ ...RESUME_CHECK_DEFAULTS, ...(this.cfg.resumeCheck || {}) }.carryMaxChars) || RESUME_CHECK_DEFAULTS.carryMaxChars;
    const cap = (v) => { const t = String(v || '').trim(); return t.length > max ? `${t.slice(0, max)}\n…（已截断，共 ${t.length} 字）` : t; };
    const tasks = this.state.data.tasks;
    let root = prev; // 续接链的起点就是原任务
    for (let i = 0; root.resumeOf && tasks[root.resumeOf] && i < 100; i++) root = tasks[root.resumeOf];
    const instructionOf = (t) => readTaskFile(t.id, 'prompt') || t.ask || '（没有记录）';
    let s = `[接续说明] 这是接着任务 ${root.id}「${root.title || ''}」上一次的工作，为了省 token 开了一个新会话：之前的对话细节不在你的上下文里，需要时自己看 git log / git diff 和相关文件。`;
    s += `\n\n[原任务最初的指令]\n${cap(instructionOf(root))}`;
    if (prev !== root) s += `\n\n[上一次（${prev.id}）的指令]\n${cap(instructionOf(prev))}`;
    s += `\n\n[上一次运行的结果汇报（${STATUS_TEXT[prev.status] || prev.status}）]\n${cap(readTaskFile(prev.id, 'result')) || '（没有留下结果）'}`;
    // 途中报过的进展里常有结果汇报没写进去的发现（例如看到过的报错），一并交接，免得新会话丢掉线索
    if (prev.progressSaid?.length) s += `\n\n[上一次途中报过的进展（可能有结果里没写的发现，需要时核对）]\n${prev.progressSaid.map((x) => `- ${x}`).join('\n')}`;
    s += worktree
      ? `\n\n[分支与工作区] 分支 ${worktree.branch}，worktree ${worktree.path}：之前的改动都在这里，接着在这里做。`
      : `\n\n[工作目录] ${dir}`;
    return `${s}\n\n[这次的指令]\n`;
  }

  /** open 只影响内置工具，两类查询都只放行标为只读的 MCP 工具。 */
  lookupArgs(_dir, open = false) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--add-dir', path.join(HOME, 'files')];
    if (open) {
      args.push('--permission-mode', 'acceptEdits', '--allowedTools', OPEN_TOOLS.join(','));
    } else {
      args.push('--tools', LOOKUP_TOOLS.join(','), '--allowedTools', LOOKUP_TOOLS.filter((t) => t !== 'Bash').join(','),
        '--permission-mode', 'default', '--strict-mcp-config', '--setting-sources', '');
    }
    return args;
  }

  /** 查询小兵的环境变量：不带任务号和确认通道（它不能请求确认）。 */
  lookupEnv() {
    const env = { ...process.env };
    delete env.BOTPROXY_SOCKET;
    delete env.BOTPROXY_TASK_ID;
    return env;
  }

  get lookupCfg() { return { ...LOOKUP_DEFAULTS, ...(this.cfg.lookup || {}) }; }
  get runCfg() { return { ...RUN_DEFAULTS, ...(this.cfg.run || {}) }; }

  /** 动手小兵的启动参数：和改代码的任务一样整个放行（root 不能用 bypassPermissions）；resume = 接着之前那次的会话。 */
  runArgs(resume) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
      '--allowedTools', OPEN_TOOLS.join(','), '--add-dir', path.join(HOME, 'files')];
    if (resume) args.push('--resume', resume);
    return args;
  }

  lookupsRunning(chatId) {
    return [...this.lookups.values()].filter((l) => !chatId || l.chatId === chatId);
  }

  /**
   * 后台查询小兵：一个只读的 `claude -p`，在原目录里跑，不建 worktree、不进任务记录。
   * 结束（完成 / 失败 / 超时）时调用 onLookupDone(lookup, { status, result })。参数不合法或超过并发上限时抛错。
   */
  startLookup({ id, chatId, prompt, cwd, kind, resume, model, open = false }) {
    const isRun = kind === 'run';
    const what = isRun ? '执行' : '查询';
    const lc = isRun ? this.runCfg : this.lookupCfg;
    if (this.stopped) throw new Error('bot 正在退出');
    const same = [...this.lookups.values()].filter((l) => (l.kind === 'run') === isRun).length;
    if (same >= lc.maxConcurrent) throw new Error(`同时运行的${what}已达上限 ${lc.maxConcurrent}，等前面的${isRun ? '做完' : '查完'}再派`);
    const dir = this.resolveCwd(cwd);
    const lookup = { id, chatId, prompt, cwd: dir, kind: isRun ? 'run' : 'lookup', startedAt: Date.now(), steps: [], stepCount: 0 };
    const ownerRules = this.ownerRules(dir, chatId);
    const input = isRun ? prompt + RUN_NOTE + ownerRules : prompt
      + '\n\n[查询说明] 这是一次只读查询：可以读文件、搜索、上网查资料、执行查看类命令；不能修改任何文件或外部系统的数据，也不要跑测试、构建或安装依赖。'
      + '会改东西的命令系统会直接拒绝，不要换写法绕过去；也不要读密钥文件（.env、私钥、bot 的 config.json 这类），需要它们才能回答时在结论里照实说。'
      + '项目根目录如果有 CLAUDE.md / AGENTS.md，需要了解项目约定时自己去读。查完直接给出结论和依据（文件路径、行号、链接），没查到的地方照实说。'
      + ownerRules;
    const args = isRun ? this.runArgs(resume) : this.lookupArgs(dir, open);
    if ((isRun && model) || lc.model) args.push('--model', (isRun && model) || lc.model);
    let final = null;
    let stderr = '';
    let timedOut = false;
    const reader = lineReader((line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === 'result') { final = ev; return; }
      if (ev.type !== 'assistant') return;
      for (const b of ev.message?.content || []) {
        if (b.type !== 'tool_use') continue;
        lookup.steps = [...lookup.steps, stepOf(b)].slice(-3);
        lookup.stepCount++;
      }
    });
    let finished = false;
    const finish = (code, err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      this.procs.delete(id);
      this.lookups.delete(id);
      // 进程退出时被一并杀掉的查询不回事件：记录留在状态里，重启后由 router 重新派
      if (this.stopped) return;
      reader.flush();
      lookup.endedAt = Date.now();
      lookup.sessionId = final?.session_id || '';
      let result = final?.result || '';
      const okay = !timedOut && !err && code === 0 && final && !final.is_error;
      const status = timedOut ? 'timeout' : okay ? 'done' : 'failed';
      if (status === 'timeout') {
        result = `${what}超过 ${lc.timeoutSec} 秒被中止，${isRun ? '可能只做了一半，现场是什么状态需要先查清楚' : '没有拿到结论'}。已执行 ${lookup.stepCount} 步${lookup.steps.length ? `，最后几步：${lookup.steps.join(' → ')}` : ''}。`;
      } else if (status === 'failed' && !result) {
        result = (err ? String(err.message || err) : stderr.trim()) || `claude 退出码 ${code}，没有输出`;
      }
      const max = this.cfg.resultMaxChars || 6000;
      if (result.length > max) result = result.slice(0, max) + `\n…（已截断，共 ${result.length} 字）`;
      log(`${lookup.kind} ${id} ${status} (${Math.round((lookup.endedAt - lookup.startedAt) / 1000)}s)`);
      this.onLookupDone(lookup, { status, result });
    };
    this.launch({ id, cmd: 'claude', args, cwd: dir, env: this.lookupEnv(), readOnly: !isRun, isolated: !isRun && !open, input,
      onData: (d) => reader.push(d), onStderr: (d) => { stderr = (stderr + d).slice(-4000); }, finish });
    this.lookups.set(id, lookup);
    const timer = setTimeout(() => { timedOut = true; this.kill(id); }, lc.timeoutSec * 1000);
    log(`${lookup.kind} ${id} started cwd=${dir}${resume ? ' (resumed)' : ''}`);
    return lookup;
  }

  /** 探测也占并发名额，可以被取消、超时和 killAll 打断，不能阻塞 bot 的事件循环。 */
  launch({ id, cmd, args, cwd, env, readOnly, isolated, input, onData, onStderr, finish }) {
    const options = { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] };
    const attach = (child) => {
      this.procs.set(id, child);
      child.on('error', (e) => finish(1, e));
      child.on('close', (code) => finish(code ?? 1));
      child.stdout.on('data', onData);
      child.stderr.on('data', onStderr);
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    };
    if (cmd !== 'claude') return attach(spawn(cmd, args, options));
    if (args.some(a => String(a).includes('\0'))) throw new Error('Claude 启动参数不能含 NUL');
    const controller = new AbortController();
    const pending = new EventEmitter();
    pending.kill = () => controller.abort();
    pending.on('error', (e) => { controller.abort(); finish(1, e); });
    pending.on('close', () => finish(1));
    this.procs.set(id, pending);
    // 受限 lookup 在探测后才隔离 settings，否则连项目有哪些服务都看不到。
    discoverMcp({ cwd, env, args: isolated ? [] : args, signal: controller.signal }).then((servers) => {
      if (controller.signal.aborted) return pending.emit('close');
      attach(spawnWithMcp(args, options, servers, readOnly, isolated));
    }).catch((e) => pending.emit('error', e));
  }

  /** 这个会话已经接不上：从所有记着它的任务上清掉，以后续接不会再去接它。 */
  forgetSession(sid) {
    for (const t of Object.values(this.state.data.tasks)) {
      if (t.sessionId !== sid) continue;
      delete t.sessionId;
      delete t.contextTokens;
    }
    this.state.save();
  }

  /** 任务结束时看 worktree 里留下了什么；什么都没留下就直接清掉。 */
  async worktreeNote(task) {
    const wt = task.worktree;
    const sum = summarize(wt);
    if (!sum) return `\n\n[工作区] 读不到 worktree ${wt.path} 的状态。`;
    if (sum.commits === 0 && sum.dirty === 0) {
      const r = removeWorktree(wt);
      if (r.removed) { task.worktreeRemoved = true; return '\n\n[工作区] 没有产生任何改动，worktree 已清理。'; }
    }
    const merge = sum.commits && sum.branch === wt.branch ? await checkMerge(wt) : null;
    const status = !sum.commits ? '' : !merge ? '无法确认合入状态。'
      : merge.blocker ? `${merge.blocker}。`
      : merge.remoteMerged ? `已合入上游 ${merge.upstream}。`
      : merge.landed && merge.note ? '改动都有着落。' // 进了 main / staging 里的另一个，具体写在 note 里
      : `已合入主目录当前分支 ${merge.cur}。`;
    return `\n\n[工作区] 分支 ${sum.branch}：${sum.commits} 个新提交，${sum.dirty} 个文件有未提交的改动。${status}${merge?.note ? `${merge.note}。` : ''}worktree 保留在 ${wt.path}。`;
  }

  /** 续接链上最新的那一次（x → x-2 → x-3）：关闭、清理都以它为准。 */
  latestOf(t) {
    const all = Object.values(this.state.data.tasks);
    // 根本没起来的、被取消的那次不算接手（原来那次已经还回待关闭）
    for (let next; (next = all.find((o) => o.resumeOf === t.id && o.chatId === t.chatId && !o.startError && o.status !== 'cancelled')); ) t = next;
    return t;
  }

  /** 记为已关闭。by: user（用户确认）| router（router 关已了结的任务）| grant（凭 owner 的有条件授权）| auto（只读 / 已取消，自动）| resumed（被续接接手）| legacy（升级前结束的）。left: 强制关闭时留下的未了结的事。 */
  markClosed(t, by, left = [], { quiet = false } = {}) {
    t.closedAt = Date.now();
    t.closedBy = by;
    if (left.length) t.closedWith = left;
    delete t.waiting;
    delete t.closeRefusedAt;
    delete t.closeRefused;
    this.state.save();
    log(`task ${t.id} closed (${by}${left.length ? `, forced with ${left.length} open item(s)` : ''})`);
    if (!quiet) this.onClosed?.(t);
  }

  /**
   * 关闭一个已经跑完的任务。有未了结的事时不关闭，返回清单；force 才强制关闭。
   * needAsked：force 只有在这个任务之前被拦下过（清单已经给用户看过）时才算数——router 的 <close force> 用它，免得第一次就带 force 绕过确认。
   * onlyClean：router 自己关（没有 owner 同意）时用——有未了结的事就不关，也不记「被拦下」（清单没给用户看过，之后的 force 不能凭它算数）。
   * grant：{ quote, basis, waiting } owner 的有条件授权（见 grants.mjs）：写了核实依据就能越过未了结的事，结果里带上原话和依据。
   * 返回 { closed, task, blockers, message }，message 是给用户看的一句话。
   */
  async closeTask(id, chatId, { force = false, by = 'user', needAsked = false, onlyClean = false, grant = null, cleanup = this.cleanMerged } = {}) {
    let t = this.state.data.tasks[id];
    if (!t || t.chatId !== chatId) return { closed: false, message: `找不到任务 ${id || '（未指定）'}。` };
    if (t.closedBy === 'resumed') t = this.latestOf(t); // 已经被续接接手：要关的是最新的那一次
    const name = `${t.id}「${t.title}」`;
    if (t.status === 'running') return { closed: false, task: t, message: `${t.id} 还在运行，跑完才能关闭；要停掉它发 /cancel ${t.id}。` };
    if (t.status === 'queued') return { closed: false, task: t, message: `${t.id} 还在排队，没有开始；不要了发 /cancel ${t.id}。` };
    if (t.closedAt) return { closed: false, task: t, message: `${t.id} 已经关闭。` };
    const { blockers, note, merge } = await checkClose(t);
    if (t.closedAt) return { closed: false, task: t, message: `${t.id} 已经关闭。` };
    let info = note ? `\n${note}。` : '';
    if (blockers.length && onlyClean) return { closed: false, task: t, blockers, message: '' };
    // 授权盖不住的：没写核实依据、检查期间又变了、授权之后才冒出来的等他决定的事
    const covered = grant && grant.basis && !merge?.changed && (!t.waiting || t.waiting === grant.waiting);
    if (blockers.length && !covered && !(force && (!needAsked || t.closeRefusedAt))) {
      t.closeRefusedAt = Date.now();
      t.closeRefused = blockers;
      this.state.save();
      return { closed: false, task: t, blockers, info, message: `${name} 还有没了结的事，先不关闭：\n${blockers.map((b) => `· ${b}`).join('\n')}${info}\n仍要关闭吗？回复「仍然关闭」，或发 /close ${t.id} force。` };
    }
    this.markClosed(t, by, blockers);
    if (grant) { t.closedGrant = { quote: grant.quote, basis: grant.basis || '', at: t.closedAt }; this.state.save(); }
    // 远端 MR 没走过系统的推送后清理。关闭时按同样的条件清理，保留分支。
    if (cleanup && merge?.landed && merge.upstream && !t.worktreeRemoved) {
      const { repo, branch, path: worktree } = t.worktree;
      const shared = () => Object.values(this.state.data.tasks).filter(o => o.worktree?.path === worktree);
      const result = await cleanMergedWorktree({ repo, branch, worktree, head: merge.tip, mayClean: () => !shared().some(isActive), log });
      if (result.done) {
        for (const o of shared()) o.worktreeRemoved = true;
        this.state.save();
        info += `\nworktree 已清理，分支 ${branch} 保留。`;
      } else info += `\nworktree 未清理（${result.reason}）。`;
    }
    const keep = t.worktree && !t.worktreeRemoved && fs.existsSync(t.worktree.path) ? `worktree 还在，不需要了可以发 /clean ${t.id}。` : '';
    return { closed: true, task: t, blockers, info, merge, message: `✓ 已关闭 ${name}。${info}${grant ? `\n（你说过「${grant.quote}」${grant.basis ? `，核实结果：${grant.basis}` : ''}${blockers.length ? `。留下：${blockers.join('；')}` : ''}）` : blockers.length ? `\n（按你的要求强制关闭，留下：${blockers.join('；')}）` : ''}${keep ? `\n${keep}` : ''}` };
  }

  /**
   * 用户确认不再需要某个任务的 worktree 时清理；有未提交改动或未合并提交时不删。
   * 任务还没关闭时，/clean 等于同时要求关闭：走和关闭一样的检查，有未了结的事就不关也不清理，force 才继续。
   */
  async cleanWorktree(id, chatId, { force = false } = {}) {
    const t = this.state.data.tasks[id];
    if (!t || t.chatId !== chatId || !t.worktree) return `${id || '（未指定）'} 没有 worktree。`;
    if (t.status === 'running') return `${id} 还在运行。`;
    const busy = () => Object.values(this.state.data.tasks).some(o => isActive(o) && o.worktree?.path === t.worktree.path);
    if (busy()) return '这个 worktree 正被另一个任务使用。';
    let closed = '', info = '', merge;
    const cur = this.latestOf(t);
    if (!cur.closedAt) {
      const r = await this.closeTask(cur.id, chatId, { force, cleanup: false });
      if (!r.closed) {
        return r.blockers
          ? `${cur.id} 还没有关闭，而且有没了结的事，worktree 没有清理：\n${r.blockers.map((b) => `· ${b}`).join('\n')}${r.info}\n仍要关闭并清理，发 /clean ${id} force。`
          : r.message;
      }
      closed = `任务已关闭${r.blockers.length ? '（强制）' : ''}；`;
      info = r.info;
      merge = r.merge;
    } else {
      merge = await checkMerge(t.worktree);
      if (merge?.note) info = `\n${merge.note}。`;
    }
    if (busy()) return '这个 worktree 正被另一个任务使用。';
    const r = removeWorktree(t.worktree, merge);
    if (r.removed) t.worktreeRemoved = true;
    this.state.save();
    return `${id}：${closed}worktree ${r.removed ? '已移除' : '未移除'}，分支 ${t.worktree.branch} ${r.branchDeleted ? '已删除' : '保留'}${r.reason ? `（${r.reason}）` : ''}。${info}`;
  }

  kill(id) {
    const child = this.procs.get(id);
    if (!child) return false;
    if (!child.pid) { child.kill(); return true; }
    try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* 已退出 */ } }
    setTimeout(() => { if (this.procs.has(id)) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已退出 */ } } }, 5000).unref();
    return true;
  }

  /** 取消在跑的任务（返回 true）或排队中的任务（返回 'queued'：从排队里拿掉，记为已取消并关闭）；都不是返回 false。 */
  cancel(id, chatId) {
    const t = this.state.data.tasks[id];
    if (!t || t.chatId !== chatId) return false;
    if (t.status === 'queued') {
      Object.assign(t, { status: 'cancelled', cancelled: true, endedAt: Date.now() });
      delete t.pending;
      log(`task ${id} cancelled while queued`);
      this.markClosed(t, 'auto'); // 没开始，什么都没做：直接关闭，Pin 随之取消
      return 'queued';
    }
    if (t.status !== 'running' || !this.procs.has(id)) return false;
    t.cancelled = true;
    this.clocks.get(id)?.clear();
    return this.kill(id);
  }

  killAll() {
    this.stopped = true;
    this.server?.close();
    fs.rmSync(paths.socket, { force: true });
    for (const id of [...this.procs.keys()]) this.kill(id);
  }
}
