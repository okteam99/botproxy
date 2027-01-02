import { spawn } from 'node:child_process';
import fs from 'node:fs';

/** 异步执行一条命令，永不 reject。group = 超时时连同它起的子进程一起杀掉。输出超过 maxChars 只留末尾一半，并标 cut。 */
export function run(cmd, args, { cwd, timeoutSec = 60, env = {}, group = false, maxChars = 40_000 } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let all = '';
    let timedOut = false;
    let cut = false;
    let done = false;
    const finish = (code, extra = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out: out.trimEnd(), err: (err + extra).trim(), all: (all + extra).trim(), timedOut, cut });
    };
    let child;
    let timer;
    try {
      child = spawn(cmd, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: group });
    } catch (e) { return finish(-1, String(e.message || e)); }
    timer = setTimeout(() => {
      timedOut = true;
      try { if (group) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }
    }, timeoutSec * 1000);
    const keep = (s) => (s.length > maxChars ? s.slice(-maxChars / 2) : s);
    for (const io of [child.stdout, child.stderr]) io.setEncoding('utf8'); // 多字节字符（中文文件名）可能被切在两块数据之间
    child.stdout.on('data', (d) => { cut ||= out.length + d.length > maxChars; out = keep(out + d); all = keep(all + d); });
    child.stderr.on('data', (d) => { err = keep(err + d); all = keep(all + d); });
    child.on('error', (e) => finish(-1, String(e.message || e)));
    child.on('close', (code) => finish(code ?? -1));
  });
}

// 同一个仓库的合并串行执行
const locks = new Map();
export function withRepoLock(repo, fn) {
  let key = String(repo || '');
  try { key = fs.realpathSync(key); } catch { /* 目录不存在，调用方会处理 */ }
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return next;
}

export const IN_PROGRESS = [
  ['MERGE_HEAD', '有一个合并正在进行'], ['CHERRY_PICK_HEAD', '有一个 cherry-pick 正在进行'], ['REVERT_HEAD', '有一个 revert 正在进行'],
  ['rebase-merge', '有一个变基正在进行'], ['rebase-apply', '有一个变基（或 am）正在进行'], ['BISECT_LOG', '有一个 bisect 正在进行'],
  ['index.lock', '仓库的 index.lock 存在（另一个 git 操作正在进行，或上次异常退出留下的）'],
];
