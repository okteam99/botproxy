// router 用的 claude 进程：流式输出的单轮进程（runClaudeStream）和常驻进程（ClaudeSession）。
// 两者都读 `--output-format stream-json`：文本一边生成一边交给 onText，收到 result 行就算这一轮结束，
// 不等进程退出。常驻进程另外用 `--input-format stream-json`，输入一条条从 stdin 喂进去。
import { spawn, execFile } from 'node:child_process';
import { paths } from './config.mjs';
import { rateLimitHit, describeRateLimit } from './usage.mjs';

/** 把子进程的标准输出按行切成 JSON 事件。 */
function eventReader(onEvent) {
  let pending = '';
  return (d) => {
    pending += d;
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const l of lines) {
      if (!l.trim()) continue;
      let ev;
      try { ev = JSON.parse(l); } catch { continue; }
      onEvent(ev);
    }
  };
}

/** 这一轮用掉的上下文大小（token）：输入 + 写缓存 + 读缓存。 */
function contextTokens(usage) {
  if (!usage) return 0;
  return (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
}

/**
 * 收集一轮的事件：文本增量交给 onText，记下首个输出的时间，等 result。
 * 结果：{ text, sessionId, ctxTokens, timing: { firstMs, genMs, totalMs } }
 */
class Turn {
  constructor({ onText, onActivity }) {
    this.t0 = Date.now();
    this.firstAt = 0;
    this.onText = onText;
    this.onActivity = onActivity;
    this.sawDelta = false;
    this.promise = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
    this.promise.catch(() => {}); // 调用方稍后才接：别让它变成未处理的拒绝
    this.settled = false;
  }

  emit(text) {
    if (!text || !this.onText) return;
    try { this.onText(text); } catch { /* 回调出错不影响这一轮 */ }
  }

  event(ev) {
    this.onActivity?.();
    if (ev.type === 'stream_event') {
      const e = ev.event || {};
      if (!this.firstAt && e.type === 'message_start') this.firstAt = Date.now();
      if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') { this.sawDelta = true; this.emit(e.delta.text); }
      return;
    }
    if (ev.type === 'assistant') {
      if (!this.firstAt) this.firstAt = Date.now();
      // 上下文大小看主循环最后一次调用；result 里的 usage 是这一轮所有调用加起来的（带工具时远大于实际上下文）
      if (!ev.parent_tool_use_id && ev.message?.usage) this.lastUsage = ev.message.usage;
      // 没有增量事件的 claude 版本：整条助手消息到了再交出去
      if (!this.sawDelta) for (const b of ev.message?.content || []) if (b.type === 'text') this.emit(b.text);
      return;
    }
    // 撞限（status 为 rejected）时这一轮多半以错误结束：记下来，失败信息里说清是哪种额度、何时重置
    if (ev.type === 'rate_limit_event') { this.rateLimit = ev.rate_limit_info || null; return; }
    if (ev.type !== 'result') return;
    const now = Date.now();
    if (ev.is_error || typeof ev.result !== 'string') {
      return this.fail(new Error(String(ev.result || (ev.errors || []).join('；') || ev.subtype || 'claude 返回了错误').slice(0, 500)));
    }
    this.done({
      text: ev.result,
      sessionId: ev.session_id || '',
      ctxTokens: contextTokens(this.lastUsage || ev.usage),
      timing: { firstMs: (this.firstAt || now) - this.t0, genMs: now - (this.firstAt || now), totalMs: now - this.t0 },
    });
  }

  done(v) { if (!this.settled) { this.settled = true; this.resolve(v); } }
  fail(e) {
    if (this.settled) return;
    this.settled = true;
    if (rateLimitHit(this.rateLimit) && e instanceof Error) e.message += `（${describeRateLimit(this.rateLimit)}）`;
    this.reject(e);
  }
}

const killHard = (child) => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } };

/**
 * 单轮进程：`claude -p --output-format stream-json`，输入从 stdin 给。
 * 收到 result 就返回 { text, sessionId, ctxTokens, timing, closed }；closed 在进程真正退出时完成
 * （同一个会话的下一轮要等它，免得两个进程同时写会话文件）。
 */
export function runClaudeStream(args, input, { timeoutSec = 300, onText, cwd = paths.routerCwd } = {}) {
  const child = spawn('claude', ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const turn = new Turn({ onText });
  let err = '';
  let exited = false;
  const closed = new Promise((resolve) => {
    child.on('close', (code) => {
      exited = true;
      turn.fail(new Error(err.trim().slice(-500) || `claude 退出码 ${code}，没有结果`));
      resolve();
    });
    child.on('error', (e) => { exited = true; turn.fail(e); resolve(); });
  });
  const timer = setTimeout(() => { turn.fail(new Error(`router 超时（${timeoutSec}s）`)); killHard(child); }, timeoutSec * 1000);
  child.stdout.on('data', eventReader((ev) => turn.event(ev)));
  child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  const finish = () => {
    clearTimeout(timer);
    // 结果已经拿到：给进程几秒自己退出，赖着不走就杀掉
    if (!exited) setTimeout(() => { if (!exited) killHard(child); }, 5000).unref();
  };
  return turn.promise.then((r) => { finish(); return { ...r, closed }; }, (e) => { finish(); killHard(child); throw e; });
}

/**
 * 常驻进程：一个 claude 进程接一个会话，输入一条条喂进去（`--input-format stream-json`）。
 * 一次只处理一轮（调用方保证串行）。进程退出、报错、超时、长时间没有任何输出都让当前这一轮失败，
 * 并且这个对象不再可用（alive 为 false）；由调用方决定重启还是退回单轮进程。
 */
export class ClaudeSession {
  /** stallSec：一轮里连续这么久没有任何事件就认为卡死（0 = 不检查，router 自己带工具时用）。 */
  constructor({ args, cwd = paths.routerCwd, stallSec = 0, onExit } = {}) {
    this.stallSec = stallSec;
    this.turn = null;
    this.alive = true;
    this.err = '';
    this.startedAt = Date.now();
    this.turns = 0;
    this.child = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.pid = this.child.pid;
    this.exited = new Promise((resolve) => {
      const gone = (e) => {
        if (!this.alive && this.dead) return;
        this.alive = false;
        this.dead = true;
        this.turn?.fail(e);
        resolve();
        onExit?.(this);
      };
      this.child.on('close', (code) => gone(new Error(`常驻进程退出了（退出码 ${code}）${this.err.trim() ? `：${this.err.trim().slice(-300)}` : ''}`)));
      this.child.on('error', (e) => gone(e));
    });
    this.child.stdout.on('data', eventReader((ev) => { if (this.turn) this.turn.event(ev); }));
    this.child.stderr.on('data', (d) => { this.err = (this.err + d).slice(-2000); });
    this.child.stdin.on('error', () => {});
  }

  /** 发一条输入，等这一轮的结果。失败时进程会被杀掉。 */
  async send(input, { timeoutSec = 300, onText } = {}) {
    if (!this.alive) throw new Error('常驻进程已经退出');
    if (this.turn) throw new Error('常驻进程正在处理上一轮');
    let stall = null;
    const armStall = () => {
      if (!this.stallSec) return;
      clearTimeout(stall);
      stall = setTimeout(() => turn.fail(new Error(`常驻进程 ${this.stallSec}s 没有任何输出，按卡死处理`)), this.stallSec * 1000);
    };
    const turn = new Turn({ onText, onActivity: armStall });
    this.turn = turn;
    const fresh = this.turns === 0;
    const timer = setTimeout(() => turn.fail(new Error(`router 超时（${timeoutSec}s）`)), timeoutSec * 1000);
    armStall();
    try {
      this.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: input } }) + '\n');
      const r = await turn.promise;
      this.turns++;
      return { ...r, fresh };
    } catch (e) {
      this.kill(); // 状态不明的进程不再复用
      throw e;
    } finally {
      clearTimeout(timer);
      clearTimeout(stall);
      this.turn = null;
    }
  }

  /** 正常收尾：关掉输入让它自己退出，几秒内不退就杀掉。 */
  close() {
    if (this.dead) return this.exited;
    this.alive = false;
    try { this.child.stdin.end(); } catch { /* 已关闭 */ }
    const t = setTimeout(() => killHard(this.child), 3000);
    t.unref();
    return this.exited.then(() => clearTimeout(t));
  }

  kill() {
    this.alive = false;
    killHard(this.child);
  }
}

let snapshotFlag; // Promise<boolean>
/**
 * 这个版本的 claude 认不认 `--system-prompt-snapshot`。新版本缺省会把系统提示词在会话第一轮记下来、
 * 之后 --resume 一直沿用（即使这次传的是新内容）；要让提示词的更新对已有会话生效，得显式关掉。
 */
export function supportsSnapshotFlag() {
  snapshotFlag ||= new Promise((resolve) => {
    execFile('claude', ['--help'], { timeout: 15_000, maxBuffer: 4e6 }, (err, out) => {
      // 没查成（超时、起不来）不记住，下次再查：这个参数在 router 会话前缀的指纹里，记错了会让各群无谓地换会话
      if (err) snapshotFlag = undefined;
      resolve(!err && /--system-prompt-snapshot\b/.test(String(out)));
    });
  });
  return snapshotFlag;
}
