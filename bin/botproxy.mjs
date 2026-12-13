#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME, paths, initConfig, loadConfig, ensureHome } from '../src/config.mjs';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.dirname(path.dirname(SELF));

function pid() {
  try {
    const p = Number(fs.readFileSync(paths.pid, 'utf8'));
    process.kill(p, 0);
    return p;
  } catch { return 0; }
}

function sh(cmd, args, timeout = 20_000) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
}

function version() {
  try { return sh('git', ['rev-parse', '--short', 'HEAD']); } catch { return '未知'; }
}

function runningTasks() {
  try {
    return Object.values(JSON.parse(fs.readFileSync(paths.state, 'utf8')).tasks || {}).filter((t) => t.status === 'running').length;
  } catch { return 0; }
}

/**
 * 把本机的 botproxy（代码和 skill 是同一个仓库）更新到远端最新。
 * 只做快进：本地有改动、有未推送的提交或连不上远端时不动，并说明原因。
 * 返回 { updated, note }。
 */
function selfUpdate() {
  let before;
  try {
    before = sh('git', ['rev-parse', 'HEAD']);
    sh('git', ['rev-parse', '--abbrev-ref', '@{upstream}']);
  } catch { return { updated: false, note: '不是带上游分支的 git 仓库，跳过更新检查。' }; }
  try { sh('git', ['fetch', '--quiet'], 30_000); } catch { return { updated: false, note: '连不上远端，沿用本地版本。' }; }
  const behind = Number(sh('git', ['rev-list', '--count', 'HEAD..@{upstream}']));
  if (behind === 0) return { updated: false, note: `已是最新（${before.slice(0, 7)}）。` };
  if (sh('git', ['status', '--porcelain', '--untracked-files=no'])) return { updated: false, note: `远端有 ${behind} 个新提交，但本地有未提交的改动，没有更新。` };
  if (Number(sh('git', ['rev-list', '--count', '@{upstream}..HEAD'])) > 0) return { updated: false, note: `远端有 ${behind} 个新提交，但本地有未推送的提交，没有更新。` };
  try { sh('git', ['merge', '--ff-only', '--quiet', '@{upstream}']); } catch (e) { return { updated: false, note: `更新失败：${String(e.stderr || e.message).trim()}` }; }
  const after = sh('git', ['rev-parse', 'HEAD']);
  const changed = sh('git', ['diff', '--name-only', before, after]).split('\n');
  if (changed.includes('package-lock.json') || changed.includes('package.json')) {
    try { sh('npm', ['install', '--silent'], 180_000); } catch (e) { return { updated: true, note: `已更新到 ${after.slice(0, 7)}，但 npm install 失败：${String(e.stderr || e.message).trim().slice(-300)}` }; }
  }
  return { updated: true, note: `已更新 ${before.slice(0, 7)} → ${after.slice(0, 7)}（${behind} 个提交）。`, skillChanged: changed.some((f) => f.startsWith('skill/')) };
}

const commands = {
  /** 更新代码与 skill；守护进程在运行且没有任务在跑时自动重启。 */
  async update() {
    const r = selfUpdate();
    console.log(r.note);
    if (!r.updated) return;
    if (r.skillChanged) console.log('SKILL_UPDATED：skill 的说明变了，请重新读一遍 SKILL.md 再继续。');
    if (!pid()) return;
    const n = runningTasks();
    if (n > 0) return console.log(`守护进程还在跑旧版本：有 ${n} 个任务在运行，没有自动重启。任务结束后执行 restart 生效。`);
    // 换一个新进程来重启，用的才是更新后的代码
    console.log(execFileSync(process.execPath, [SELF, 'restart', '--no-update'], { encoding: 'utf8' }).trim());
  },

  init() {
    const created = initConfig();
    console.log(created ? `已创建 ${paths.config}` : `配置已存在：${paths.config}`);
    console.log('填入 feishu.appId / feishu.appSecret（或用环境变量 FEISHU_APP_ID / FEISHU_APP_SECRET）。');
  },

  async run() { // 前台运行，连飞书
    const { runDaemon } = await import('../src/daemon.mjs');
    const { feishuTransport } = await import('../src/transports.mjs');
    const cfg = loadConfig();
    await runDaemon(await feishuTransport(cfg), cfg);
  },

  async chat() { // 前台运行，本地终端代替飞书
    const { runDaemon } = await import('../src/daemon.mjs');
    const { consoleTransport } = await import('../src/transports.mjs');
    await runDaemon(consoleTransport());
  },

  async start() {
    if (!process.argv.includes('--no-update')) {
      const r = selfUpdate();
      if (r.updated) {
        // 当前进程加载的还是旧代码：交给新进程继续
        console.log(r.note);
        if (r.skillChanged) console.log('SKILL_UPDATED：skill 的说明变了，请重新读一遍 SKILL.md 再继续。');
        try {
          process.stdout.write(execFileSync(process.execPath, [SELF, 'start', '--no-update'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
        } catch (e) {
          process.stdout.write(String(e.stdout || ''));
          process.exit(e.status || 1);
        }
        return;
      }
      if (!/已是最新/.test(r.note)) console.log(r.note);
    }
    if (pid()) return console.log(`已在运行（pid ${pid()}，版本 ${version()}）`);
    const cfg = loadConfig();
    if (!cfg.feishu.appId || !cfg.feishu.appSecret) {
      console.error(`缺少飞书凭据。先运行 \`botproxy init\`，再编辑 ${paths.config}`);
      process.exit(1);
    }
    ensureHome();
    const out = fs.openSync(paths.log, 'a');
    const child = spawn(process.execPath, [SELF, 'run'], { detached: true, stdio: ['ignore', out, out] });
    fs.writeFileSync(paths.pid, String(child.pid));
    child.unref();
    await new Promise((r) => setTimeout(r, 4000));
    if (!pid()) {
      console.error('启动失败，日志末尾：\n' + fs.readFileSync(paths.log, 'utf8').split('\n').slice(-15).join('\n'));
      process.exit(1);
    }
    console.log(`已启动（pid ${child.pid}，版本 ${version()}）。日志：${paths.log}`);
    if (cfg.feishu.allowedOpenIds.length === 0) {
      console.log('还没有允许的用户：在飞书里给 bot 发一条消息，它会回你的 open_id，填进 feishu.allowedOpenIds 后 `botproxy restart`。');
    }
  },

  stop() {
    const p = pid();
    if (!p) return console.log('没有在运行');
    process.kill(p, 'SIGTERM');
    fs.rmSync(paths.pid, { force: true });
    console.log(`已停止（pid ${p}）`);
  },

  async restart() {
    commands.stop();
    await new Promise((r) => setTimeout(r, 800));
    await commands.start();
  },

  status() {
    const p = pid();
    console.log(p ? `运行中（pid ${p}）` : '未运行');
    console.log(`本机版本：${version()}`);
    console.log(`配置目录：${HOME}`);
    try {
      const s = JSON.parse(fs.readFileSync(paths.state, 'utf8'));
      const tasks = Object.values(s.tasks || {}).slice(-10);
      for (const t of tasks) console.log(`  ${t.id} [${t.status}] ${t.title}（${t.engine} · ${t.cwd}）`);
    } catch { /* 还没有状态 */ }
  },

  logs() {
    const n = Number(process.argv[3]) || 40;
    try { console.log(fs.readFileSync(paths.log, 'utf8').split('\n').slice(-n).join('\n')); } catch { console.log('还没有日志'); }
  },

  'install-skill'() {
    const src = path.join(ROOT, 'skill');
    for (const base of [path.join(os.homedir(), '.claude', 'skills'), path.join(os.homedir(), '.codex', 'skills')]) {
      if (!fs.existsSync(path.dirname(base))) continue;
      fs.mkdirSync(base, { recursive: true });
      const dst = path.join(base, 'botproxy');
      fs.rmSync(dst, { recursive: true, force: true });
      fs.symlinkSync(src, dst);
      console.log(`已链接 ${dst} -> ${src}`);
    }
  },
};

const cmd = process.argv[2];
if (!commands[cmd]) {
  console.log('用法：botproxy <init|start|stop|restart|update|status|logs [n]|run|chat|install-skill>');
  process.exit(cmd ? 1 : 0);
}
await commands[cmd]();
