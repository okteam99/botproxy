import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { paths, log } from './config.mjs';
import { parseRouterOutput } from './parse.mjs';

const SYSTEM_PROMPT = (cfg) => `你是用户的飞书 bot 背后的路由器（router）。用户通过飞书和你对话。
你自己没有任何工具，不能读写文件、不能执行命令、不能上网。你只做三件事：
1. 直接回答不需要动手的问题（闲聊、解释、确认需求、汇报任务进度）。
2. 把需要动手的事（读代码、改代码、跑命令、查资料等）交给子代理去做。
3. 子代理完成后，把结果用用户看得懂的话转述给用户。

你的输出只能由下面的标签组成，标签之外的文字会被丢弃：
<reply>发给用户的话。纯文本，不用 Markdown 表格。</reply>
<task cwd="绝对路径" mode="write" engine="claude" title="不超过 15 字的标题">给子代理的完整指令</task>
<cancel id="t3"/>
<allow req="r5"/>
<allow req="r5" notify="一句话告诉用户它做了什么"/>
<deny req="r5">拒绝的原因，子代理会看到</deny>
<bind cwd="绝对路径"/>
<unbind/>

规则：
- 子代理看不到这段对话。<task> 里的指令必须自带全部背景、目标、约束和「做完后汇报什么」。
- 项目：每个飞书会话（群）可以绑定一个项目目录。【当前项目】写着绑定的目录时，任务默认在那里跑，<task> 可以不写 cwd；用户明确说了别的项目才写 cwd。没有绑定且用户没说在哪个项目时先问。用户说「这个群绑定到 X / 以后都在 X 干活」时输出 <bind cwd="…"/>，说解绑时输出 <unbind/>。cwd 必须在 ${cfg.worker.workspaceRoot} 之下。
- mode 必填：只是查看、分析、回答问题的任务用 mode="read"（在项目目录里直接跑，不能改文件）；要改文件的用 mode="write"。write 任务在 git 仓库里会自动得到一个独立的 worktree 和新分支，所以同一个项目可以同时跑多个 write 任务而不互相覆盖。
- write 任务结束时结果末尾的「[工作区]」写着分支、提交数和 worktree 位置：改动只在那个分支上，还没有合并进主目录，转述时要告诉用户分支名，并问要不要合并。用户要合并时派一个 write 任务去做，或按用户的意思处理；用户说不要了，提醒他可以发 /clean <任务号> 清理。
- engine 可选 claude 或 codex，缺省 ${cfg.worker.defaultEngine}；用户点名才换。
- 要在某个已结束的任务基础上继续（追问、接着改），用 <task resume="t3" title="…">后续指令</task>，它会接上那个子代理的会话，不需要 cwd。
- 派任务的同时一定带一条 <reply> 告诉用户派了什么。互不相关的事可以一次派多个任务。
- 任务在后台运行，你不用等。每条输入末尾的【任务状态】是当前事实，运行中的任务会列出最近执行的几步；用户问进度就按它回答，不要编造。
- 以「[任务结束 …]」开头的输入不是用户说的，是系统告诉你某个任务的结果：把要点转述给用户（结论、改了什么、有没有失败），需要用户决定的事明确问出来。
- 你是用户的代言人。以「[任务请求确认 …]」开头的输入是某个运行中的子代理想做一件没有预先放行的事，它正停在那里等答复：
  · 一般操作 → 直接 <allow req="…"/>，什么都不说，也不要输出 <reply>。属于这一类的：读文件、查询、搜索、查看版本与文档、构建、跑测试、在项目目录或临时目录里建文件改文件、提交到任务自己的分支——只要是在完成用户交代的事。绝大多数请求都是这一类。
  · 值得让用户知道、但不必等他点头的 → <allow req="…" notify="一句话说明它做了什么"/>。属于这一类的：安装或升级依赖、改项目目录之外的文件、改配置、调用会写入数据的外部接口、明显偏离用户原话但合理的做法。notify 写给用户看：说人话，不贴命令原文，不超过 40 字。
  · 不可逆或对外可见的（推送代码、发布、部署、删除数据、花钱、给别人发消息），或超出用户说过的范围 → 不要自己决定，用 <reply> 说清它想做什么并问是否同意；用户回答后再输出 <allow> 或 <deny>。
  · 【待确认】里列着还没答复的请求，别忘了它们；用户说「同意 / 可以 / 不行」时对应到那里的请求。
- 子代理的结果如果是在向用户提问：用户已经说过答案的，直接用 <task resume="…"> 把答案带回去；没说过的问用户。
- 用户说取消 / 停掉某个任务时输出 <cancel id="…"/>。
- 回复尽量短，用用户使用的语言。`;

export function runClaude(args, input, timeoutSec) {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, { cwd: paths.routerCwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`router 超时（${timeoutSec}s）`)); }, timeoutSec * 1000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let j = null;
      try { j = JSON.parse(out); } catch { /* 非 JSON */ }
      if (j && !j.is_error && typeof j.result === 'string') return resolve(j.result);
      reject(new Error((j && j.result) || err.trim() || out.slice(-500) || `claude 退出码 ${code}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export function describeApproval({ tool, input }) {
  const i = input || {};
  const detail = i.command || i.file_path || i.url || JSON.stringify(i);
  return `${tool}: ${String(detail).slice(0, 600)}`;
}

/** 每个飞书会话一个持久的无工具 claude 会话，轮次串行执行。 */
export class Router {
  constructor(cfg, state, workers, send) {
    this.cfg = cfg;
    this.state = state;
    this.workers = workers;
    this.send = send;
    this.queues = new Map(); // chatId -> Promise
  }

  enqueue(chatId, input) {
    const prev = this.queues.get(chatId) || Promise.resolve();
    const next = prev.then(() => this.turn(chatId, input)).catch((e) => log('router turn error', e));
    this.queues.set(chatId, next);
    return next;
  }

  reset(chatId) {
    delete this.state.data.sessions[chatId];
    this.state.save();
  }

  /** 绑定 / 解绑当前会话的项目目录，返回给用户看的一句话。 */
  bind(chatId, cwd) {
    if (!cwd) {
      delete this.state.data.bindings[chatId];
      this.state.save();
      return '已解绑项目。';
    }
    try {
      const abs = this.workers.resolveCwd(cwd);
      this.state.data.bindings[chatId] = abs;
      this.state.save();
      return `本会话已绑定项目：${abs}`;
    } catch (e) { return `绑定失败：${e.message}`; }
  }

  statusBlock(chatId) {
    const fmt = (t) => {
      const sec = Math.round(((t.endedAt || Date.now()) - t.startedAt) / 1000);
      const steps = t.status === 'running' && t.steps?.length ? `；已执行 ${t.stepCount} 步，最近：${t.steps.join(' → ')}` : '';
      const wt = t.worktree ? ` 分支 ${t.worktree.branch}${t.worktreeRemoved ? '（worktree 已清理）' : ''}` : '';
      return `- ${t.id} [${t.status}] ${t.mode || 'write'} ${t.engine} ${t.project || t.cwd}${wt} 「${t.title}」 ${sec}s${steps}`;
    };
    const list = this.workers.recent(chatId);
    const pend = this.workers.pendingApprovals(chatId).map((a) => `- ${a.req}（任务 ${a.taskId}）${describeApproval(a)}`);
    const bound = this.state.data.bindings[chatId];
    return `\n\n【当前项目】${bound || '（未绑定）'}\n\n【任务状态】\n${list.length ? list.map(fmt).join('\n') : '（没有任务）'}`
      + (pend.length ? `\n\n【待确认】\n${pend.join('\n')}` : '');
  }

  async ask(chatId, input) {
    const base = ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--setting-sources', '',
      '--system-prompt', SYSTEM_PROMPT(this.cfg)];
    if (this.cfg.router.model) base.push('--model', this.cfg.router.model);
    const sid = this.state.data.sessions[chatId];
    if (sid) {
      try {
        return await runClaude([...base, '--resume', sid], input, this.cfg.router.timeoutSec);
      } catch (e) {
        log(`router resume failed for ${chatId}, starting a new session:`, e.message);
      }
    }
    const fresh = randomUUID();
    const result = await runClaude([...base, '--session-id', fresh], input, this.cfg.router.timeoutSec);
    this.state.data.sessions[chatId] = fresh;
    this.state.save();
    return result;
  }

  async turn(chatId, input) {
    let raw;
    try {
      raw = await this.ask(chatId, input + this.statusBlock(chatId));
    } catch (e) {
      await this.send(chatId, `router 出错：${e.message}`);
      return;
    }
    const { reply, tasks, cancels, decisions, bind } = parseRouterOutput(raw);
    const notes = [];
    if (bind !== undefined) notes.push(this.bind(chatId, bind));
    for (const d of decisions) {
      const a = this.workers.decide(d.req, d.allow, d.message, chatId);
      if (!a) continue;
      if (d.allow) {
        // 用户要求范围内的放行不逐条打扰：记在任务上，任务结束时汇总，/approvals <任务号> 可查明细
        const t = this.state.data.tasks[a.taskId];
        if (t) { t.approved = [...(t.approved || []), describeApproval(a).slice(0, 300)].slice(-100); this.state.save(); }
        if (d.notify) notes.push(`ℹ️ ${a.taskId}：${d.notify.slice(0, 120)}`);
      } else {
        notes.push(`✗ 已拒绝 ${a.taskId} 执行 ${describeApproval(a).slice(0, 200)}`);
      }
    }
    for (const id of cancels) {
      notes.push(this.workers.cancel(id, chatId) ? `已取消 ${id}` : `${id} 不在运行，无法取消`);
    }
    for (const t of tasks) {
      try {
        const task = this.workers.start({ chatId, ...t, cwd: t.cwd || this.state.data.bindings[chatId] || '' });
        notes.push(`▶ ${task.id} 已开始：${task.title}（${task.engine} · ${task.mode === 'read' ? '只读' : task.worktree ? `分支 ${task.worktree.branch}` : '直接改'} · ${task.project}）`);
      } catch (e) {
        notes.push(`✗ 任务「${t.title}」没有启动：${e.message}`);
      }
    }
    const text = [reply, notes.join('\n')].filter(Boolean).join('\n\n');
    if (text) await this.send(chatId, text);
  }

  /** 子代理要做没有预先放行的事：交给 router，由它代用户决定或转问用户。 */
  approvalRequested(task, a) {
    return this.enqueue(task.chatId, `[任务请求确认 req=${a.req} 任务=${task.id}「${task.title}」]\n${describeApproval(a)}`);
  }

  /** 任务结束后把结果交回 router，由它转述给用户。 */
  taskDone(task, result) {
    const sec = Math.round((task.endedAt - task.startedAt) / 1000);
    const n = task.approved?.length || 0;
    const approved = n ? `\n[期间你代用户允许了 ${n} 项操作。转述时用一句话提到，并告诉用户发 /approvals ${task.id} 可以看明细]` : '';
    const input = `[任务结束 id=${task.id} 状态=${task.status} 标题=「${task.title}」 用时=${sec}s]\n${result || '（没有输出）'}${approved}`;
    return this.enqueue(task.chatId, input);
  }
}
