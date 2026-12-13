import { rulesBlock } from './memory.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths, log, HOME } from './config.mjs';
const PREVIEW_BIN = fileURLToPath(new URL('../bin/botproxy.mjs', import.meta.url));
import { repoInfo, createWorktree, summarize, removeWorktree } from './worktree.mjs';

const APPROVE_MCP = fileURLToPath(new URL('./approve-mcp.mjs', import.meta.url));

/** 子任务：每个任务一个后台 `claude -p` 或 `codex exec` 进程。 */
export class Workers {
  constructor(cfg, state, onDone, onApproval, onProgress) {
    this.onProgress = onProgress || (() => {});
    this.cfg = cfg.worker;
    this.state = state;
    this.onDone = onDone;
    this.onApproval = onApproval;
    this.approvals = new Map(); // reqId -> { taskId, chatId, tool, input, resolve }
    this.reqSeq = 0;
    this.procs = new Map(); // id -> child
    // 上次进程退出时还在跑的任务已经丢了
    for (const t of Object.values(state.data.tasks)) {
      if (t.status === 'running') { t.status = 'lost'; t.endedAt = Date.now(); }
    }
    state.save();
  }

  /** 子任务的确认请求经本机 unix socket 进来（目录权限 700，只有本用户能连）。 */
  listen() {
    fs.rmSync(paths.socket, { force: true });
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', async () => {
        let answer = { allow: false, message: '请求无效' };
        try {
          const { taskId, tool, input } = JSON.parse(body);
          const task = this.state.data.tasks[taskId];
          if (task && task.status === 'running') answer = await this.requestApproval(task, tool, input);
        } catch (e) { log('approval request error', e.message); }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(answer));
      });
    });
    server.listen(paths.socket);
    this.server = server;
  }

  requestApproval(task, tool, input) {
    const req = `r${++this.reqSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.decide(req, false, '等待确认超时'), this.cfg.approvalTimeoutMin * 60_000);
      this.approvals.set(req, { req, taskId: task.id, chatId: task.chatId, tool, input, resolve: (a) => { clearTimeout(timer); resolve(a); } });
      log(`task ${task.id} asks approval ${req}: ${tool}`);
      this.onApproval(task, { req, tool, input });
    });
  }

  decide(req, allow, message, chatId) {
    const a = this.approvals.get(req);
    if (!a || (chatId && a.chatId !== chatId)) return null;
    this.approvals.delete(req);
    log(`approval ${req} ${allow ? 'allowed' : 'denied'}`);
    a.resolve({ allow, message });
    return a;
  }

  markAsked(req) {
    const a = this.approvals.get(req);
    if (a) a.asked = true;
  }

  pendingApprovals(chatId) {
    return [...this.approvals.values()].filter((a) => a.chatId === chatId);
  }

  running(chatId) {
    return Object.values(this.state.data.tasks).filter((t) => t.status === 'running' && (!chatId || t.chatId === chatId));
  }

  recent(chatId, n = 8) {
    return Object.values(this.state.data.tasks).filter((t) => t.chatId === chatId).slice(-n);
  }

  resolveCwd(cwd) {
    const root = path.resolve(this.cfg.workspaceRoot);
    const abs = path.resolve(cwd || this.cfg.defaultCwd);
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error(`工作目录必须在 ${root} 之下：${abs}`);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`工作目录不存在：${abs}`);
    return abs;
  }

  /** 返回任务记录；参数不合法时抛错。mode: write（默认，git 仓库里会建 worktree）| read（只读，在原目录跑）。 */
  start({ chatId, prompt, cwd, engine, title, resume, mode, owner, slug }) {
    if (this.running().length >= this.cfg.maxConcurrent) throw new Error(`同时运行的任务已达上限 ${this.cfg.maxConcurrent}`);
    let prev = null;
    if (resume) {
      prev = this.state.data.tasks[resume];
      if (!prev || prev.chatId !== chatId) throw new Error(`找不到可续接的任务 ${resume}`);
      if (prev.status === 'running') throw new Error(`任务 ${resume} 还在运行`);
      if (!prev.sessionId) throw new Error(`任务 ${resume} 没有可续接的会话`);
    }
    const eng = prev ? prev.engine : (engine || this.cfg.defaultEngine);
    if (eng !== 'claude' && eng !== 'codex') throw new Error(`不支持的引擎：${eng}`);
    const taskMode = prev ? prev.mode : (mode === 'read' ? 'read' : 'write');
    const project = prev ? prev.project : this.resolveCwd(cwd);
    const repo = repoInfo(project);
    const projectKey = repo ? repo.root : project;
    const sameProject = this.running().filter((t) => t.projectKey === projectKey).length;
    if (sameProject >= this.cfg.maxPerProject) throw new Error(`项目 ${projectKey} 同时运行的任务已达上限 ${this.cfg.maxPerProject}`);

    // 任务号用 router 起的英文短名（也是分支名）；续接的任务沿用原名加序号
    const base = prev ? (prev.slug || prev.id) : (slug || `task-${++this.state.data.seq}`);
    let id = base;
    for (let i = 2; this.state.data.tasks[id]; i++) id = `${base}-${i}`;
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
    if (worktree && !prev) {
      prompt += `\n\n[工作区说明] 你在一个独立的 git worktree 里工作：${worktree.path}，分支 ${worktree.branch}（从主目录 ${worktree.repo} 当时的 HEAD 建出，不含主目录里没提交的改动）。`
        + '只在这个目录里改动；完成后把改动提交到这个分支。不要 push，不要切换分支，不要修改主目录或别的 worktree。';
    } else if (taskMode === 'read' && !prev) {
      prompt += '\n\n[工作区说明] 这是只读任务：可以读文件、执行查询类命令，不要修改任何文件。';
    }
    prompt += '\n\n[图片说明] 产出本身是图片（logo、截图、图表）时，在结果里写出每张图片的绝对路径和它是什么，大总管会把图直接发给用户；不用为了看图另起预览。';
    {
      // 用户在飞书里，看不到本机地址：要给他看页面、设计稿时发临时公网地址
      prompt += `\n\n[预览规则] 做出了需要用户亲眼看的东西（网页、设计稿、可交互的原型、生成的 HTML 报告）时，不要给 localhost / 127.0.0.1 这类本机地址，用户打不开。执行 \`node ${PREVIEW_BIN} preview <本机端口，或目录，或单个 HTML 文件> [分钟]\` 生成一个临时公网地址，把它输出的地址和有效期写进你的结果里。有效期默认 15 分钟，到时自动关闭；用户明确要更久时才加长（最多 120）。这个地址谁拿到都能打开，所以只预览要给用户看的那个页面或目录，不要把含密钥、凭据、内部数据的目录或服务暴露出去。`;
    }
    prompt += rulesBlock(this.state, (this.state.data.bindings || {})[chatId] || project || dir);
    if (eng === 'claude') {
      prompt += '\n\n[分工说明] 在这一个任务里把事情做完，不要建议另开任务。需要并行或分工时用你自己的 subagent（Agent 工具），并按活的难度给 subagent 选模型以节省成本：'
        + '跑测试、跑检查、核对结果、截图比对、查找文件、整理清单这类机械性的活用 haiku；'
        + '方案设计、架构取舍、核心实现、疑难排查、代码审查保持高级模型（不指定模型即沿用你自己的），不要降级。拿不准时不降级。';
    }

    const task = { id, slug: base, chatId, owner: owner || prev?.owner || '', title, engine: eng, mode: taskMode, project, projectKey, cwd: dir, worktree, status: 'running', startedAt: Date.now(), resumeOf: resume || undefined };
    this.state.data.tasks[id] = task;
    this.state.save();

    const outFile = path.join(paths.tasks, `${id}.out`);
    let cmd, args;
    if (eng === 'claude') {
      cmd = 'claude';
      args = ['-p', '--output-format', 'stream-json', '--verbose', ...this.cfg.claudeArgs];
      args.push('--add-dir', path.join(HOME, 'files')); // 用户发来的图片和文件
      if (prev) args.push('--resume', prev.sessionId);
      if (taskMode === 'read') args.push('--disallowedTools', 'Edit,Write,NotebookEdit');
      // 没有预先放行的操作不直接拒绝，而是经这个工具交给 router 决定
      const mcp = { mcpServers: { botproxy: { command: process.execPath, args: [APPROVE_MCP], env: { BOTPROXY_SOCKET: paths.socket, BOTPROXY_TASK_ID: id } } } };
      args.push('--mcp-config', JSON.stringify(mcp), '--permission-prompt-tool', 'mcp__botproxy__approve');
    } else {
      cmd = 'codex';
      const codexArgs = taskMode === 'read' ? ['--sandbox', 'read-only'] : this.cfg.codexArgs;
      args = prev
        ? ['exec', 'resume', prev.sessionId, '--skip-git-repo-check', '-o', outFile, ...codexArgs, '-']
        : ['exec', '--skip-git-repo-check', '--json', '-o', outFile, ...codexArgs, '-'];
    }

    const child = spawn(cmd, args, {
      cwd: dir, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, MCP_TOOL_TIMEOUT: String((this.cfg.approvalTimeoutMin + 5) * 60_000) },
    });
    this.procs.set(id, child);
    let stdout = '';
    let stderr = '';
    const fresh = []; // 上次进度检查之后的新动作
    let lastEventAt = Date.now();
    let final = null; // claude 流式输出里的 result 行
    let pending = '';
    const onLine = (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === 'result') { final = ev; return; }
      if (ev.type !== 'assistant') return;
      for (const b of ev.message?.content || []) {
        // 子代理中途说的话（它对自己进展的描述）和动作都记下来，供进度汇报用
        if (b.type === 'text' && b.text?.trim()) { fresh.push(`说：${b.text.trim().replace(/\s+/g, ' ').slice(0, 300)}`); lastEventAt = Date.now(); }
        if (b.type !== 'tool_use') continue;
        const i = b.input || {};
        const detail = String(i.command || i.file_path || i.pattern || i.description || i.query || i.url || '').replace(/\s+/g, ' ').slice(0, 80);
        task.steps = [...(task.steps || []), `${b.name}${detail ? ' ' + detail : ''}`].slice(-3);
        task.stepCount = (task.stepCount || 0) + 1;        fresh.push(`做：${b.name}${detail ? ' ' + detail : ''}`);
        if (fresh.length > 40) fresh.splice(0, fresh.length - 40);
        lastEventAt = Date.now();
      }
    };
    child.stdout.on('data', (d) => {
      if (eng !== 'claude') { stdout += d; if (stdout.length > 8e6) stdout = stdout.slice(-4e6); return; }
      pending += d;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const l of lines) if (l.trim()) onLine(l);
    });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);

    const timer = setTimeout(() => {
      task.timedOut = true;
      this.kill(id);
    }, this.cfg.timeoutMin * 60_000);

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
        const idleMin = Math.round((Date.now() - lastEventAt) / 60_000);
        // 没有新动作也不算久：不打扰 router；很久没动静才报一次可能卡住
        if (fresh.length || idleMin >= 10) {
          this.onProgress(task, { entries: fresh.splice(0), idleMin, stepCount: task.stepCount || 0 });
        }
        scheduleCheck();
      }, min * 60_000);
    };
    scheduleCheck();

    let finished = false;
    const finish = (code, err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(progressTimer);
      this.procs.delete(id);
      for (const a of this.pendingApprovals(task.chatId)) if (a.taskId === id) this.decide(a.req, false, '任务已结束');
      task.endedAt = Date.now();
      let result = '';
      if (eng === 'claude') {
        if (pending.trim()) onLine(pending);
        if (final) {
          result = final.result || '';
          task.sessionId = final.session_id;
          if (final.is_error) code = code || 1;
        } else if (!code) code = 1; // 没有 result 行就不算成功
      } else {
        try { result = fs.readFileSync(outFile, 'utf8'); } catch { /* 没写出最终消息 */ }
        const m = stdout.match(/"thread_id"\s*:\s*"([^"]+)"/) || stdout.match(/"session_id"\s*:\s*"([^"]+)"/);
        task.sessionId = m ? m[1] : (prev ? prev.sessionId : undefined);
      }
      if (task.cancelled) task.status = 'cancelled';
      else if (task.timedOut) task.status = 'timeout';
      else task.status = code === 0 && !err ? 'done' : 'failed';
      if (task.status !== 'done' && !result) result = err ? String(err.message || err) : stderr.trim();
      const max = this.cfg.resultMaxChars;
      if (result.length > max) result = result.slice(0, max) + `\n…（已截断，共 ${result.length} 字）`;
      if (worktree) result += this.worktreeNote(task);
      fs.writeFileSync(path.join(paths.tasks, `${id}.result.txt`), result);
      this.state.save();
      log(`task ${id} ${task.status} (${eng}, ${Math.round((task.endedAt - task.startedAt) / 1000)}s)`);
      this.onDone(task, result);
    };
    child.on('error', (e) => finish(1, e));
    child.on('close', (code) => finish(code ?? 1));

    log(`task ${id} started (${eng}) cwd=${dir} title=${title}`);
    return task;
  }

  /** 任务结束时看 worktree 里留下了什么；什么都没留下就直接清掉。 */
  worktreeNote(task) {
    const wt = task.worktree;
    const sum = summarize(wt);
    if (!sum) return `\n\n[工作区] 读不到 worktree ${wt.path} 的状态。`;
    if (sum.commits === 0 && sum.dirty === 0) {
      const r = removeWorktree(wt);
      if (r.removed) { task.worktreeRemoved = true; return '\n\n[工作区] 没有产生任何改动，worktree 已清理。'; }
    }
    return `\n\n[工作区] 分支 ${sum.branch}：${sum.commits} 个新提交，${sum.dirty} 个文件有未提交的改动。worktree 保留在 ${wt.path}；主目录 ${wt.repo} 没有被改动，改动还没有合并。`;
  }

  /** 用户确认不再需要某个任务的 worktree 时清理；有未提交改动或未合并提交时不删。 */
  cleanWorktree(id, chatId) {
    const t = this.state.data.tasks[id];
    if (!t || t.chatId !== chatId || !t.worktree) return `${id || '（未指定）'} 没有 worktree。`;
    if (t.status === 'running') return `${id} 还在运行。`;
    if (Object.values(this.state.data.tasks).some((o) => o.status === 'running' && o.worktree?.path === t.worktree.path)) return '这个 worktree 正被另一个任务使用。';
    const r = removeWorktree(t.worktree);
    if (r.removed) t.worktreeRemoved = true;
    this.state.save();
    return `${id}：worktree ${r.removed ? '已移除' : '未移除'}，分支 ${t.worktree.branch} ${r.branchDeleted ? '已删除' : '保留'}${r.reason ? `（${r.reason}）` : ''}。`;
  }

  kill(id) {
    const child = this.procs.get(id);
    if (!child) return false;
    try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* 已退出 */ } }
    setTimeout(() => { if (this.procs.has(id)) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已退出 */ } } }, 5000).unref();
    return true;
  }

  cancel(id, chatId) {
    const t = this.state.data.tasks[id];
    if (!t || t.chatId !== chatId || t.status !== 'running') return false;
    t.cancelled = true;
    return this.kill(id);
  }

  killAll() {
    this.server?.close();
    fs.rmSync(paths.socket, { force: true });
    for (const id of [...this.procs.keys()]) this.kill(id);
  }
}
