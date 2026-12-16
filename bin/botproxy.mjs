#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME, paths, initConfig, loadConfig, ensureHome } from '../src/config.mjs';
import { ROOT, version, headCommit, selfUpdate } from '../src/update.mjs';
import { startPreview, runPreview, stopPreviews } from '../src/preview.mjs';
import { askApproval, askResult } from '../src/ask.mjs';
import { claimCode } from '../src/claim.mjs';
import { checklistText, missingScopes, missingText } from '../src/scopes.mjs';

const SELF = fileURLToPath(import.meta.url);

function pid() {
  try {
    const p = Number(fs.readFileSync(paths.pid, 'utf8'));
    process.kill(p, 0);
    return p;
  } catch { return 0; }
}

function runningTasks() {
  try {
    return Object.values(JSON.parse(fs.readFileSync(paths.state, 'utf8')).tasks || {}).filter((t) => t.status === 'running').length;
  } catch { return 0; }
}

const commands = {
  /** 更新代码与 skill；守护进程在运行且没有任务在跑时自动重启。 */
  async update() {
    const quiet = process.argv.includes('--quiet');
    const r = selfUpdate();
    if (!quiet || r.updated) console.log(r.note);
    if (r.updated && r.skillChanged) console.log('SKILL_UPDATED：skill 的说明变了，请重新读一遍 SKILL.md 再继续。');
    if (!pid()) return;
    // 守护进程启动时的版本和磁盘上的不一样（刚更新，或本机改过代码）就需要重启
    let running = '';
    try { running = fs.readFileSync(paths.version, 'utf8').trim(); } catch { /* 旧版本启动的，没有记录 */ }
    if (running === headCommit()) return;
    const n = runningTasks();
    if (n > 0) return console.log(`守护进程还在跑旧版本：有 ${n} 个任务在运行，没有自动重启。任务结束后会自动切换。`);
    // 换一个新进程来重启，用的才是更新后的代码
    try {
      console.log(execFileSync(process.execPath, [SELF, 'restart', '--no-update'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim());
    } catch (e) {
      console.log(`重启失败：${String(e.stdout || '').trim()} ${String(e.stderr || '').trim().split('\n')[0]}`);
      process.exitCode = 1;
    }
  },

  init() {
    const created = initConfig();
    console.log(created ? `已创建 ${paths.config}` : `配置已存在：${paths.config}`);
    console.log('填入 feishu.appId / feishu.appSecret（或用环境变量 FEISHU_APP_ID / FEISHU_APP_SECRET）。');
    console.log('\n' + checklistText());
  },

  async run() { // 前台运行，连飞书
    const { runDaemon } = await import('../src/daemon.mjs');
    const { feishuTransport } = await import('../src/transports.mjs');
    const cfg = loadConfig();
    fs.writeFileSync(paths.version, headCommit());
    await runDaemon(await feishuTransport(cfg), cfg, { selfPath: SELF });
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
      console.log(`还没有 owner。在飞书 / Lark 里把认领码 ${claimCode()} 发给 bot，发的人就成为 owner（不用改配置、不用重启）。认领码只给要当 owner 的人。`);
      console.log('\n' + checklistText());
    }
  },

  /** 汇总日志里的 turn-timing 行：router 每一轮的耗时，按输入类型和调用方式分组。用法：timing [最近多少轮，缺省 500] */
  timing() {
    const n = Number(process.argv[3]) || 500;
    let lines = [];
    try { lines = fs.readFileSync(paths.log, 'utf8').split('\n').filter((l) => l.includes(' turn-timing ')); } catch { /* 没有日志 */ }
    const recs = lines.slice(-n).map((l) => { try { return JSON.parse(l.slice(l.indexOf('{'))); } catch { return null; } }).filter(Boolean);
    if (!recs.length) return console.log('日志里还没有耗时记录（router.timing 开着时每一轮记一行 turn-timing）。');
    const pct = (xs, p) => { const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b); return s.length ? `${(s[Math.min(s.length - 1, Math.floor(s.length * p))] / 1000).toFixed(1)}s` : '-'; };
    const groups = new Map();
    for (const r of recs) { const k = `${r.kind} / ${r.mode || '-'}`; groups.set(k, [...(groups.get(k) || []), r]); }
    console.log(`最近 ${recs.length} 轮（中位数 / 90 分位）。到第一条回复 = 输入到达到第一条回复发出；等消息 = 用户消息先等几秒看有没有接着发的（router.debounceMs）；排队 = 等前面的轮次；首个输出 = 交给进程到模型开始输出；整轮 = 输入到达到这一轮结束。`);
    for (const [k, rs] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
      const col = (f) => `${pct(rs.map((r) => r[f]), 0.5)} / ${pct(rs.map((r) => r[f]), 0.9)}`;
      console.log(`${k}：${rs.length} 轮　到第一条回复 ${col('replyMs')}　等消息 ${col('holdMs')}　排队 ${col('waitMs')}　首个输出 ${col('firstMs')}　生成 ${col('genMs')}　执行与发送 ${col('applyMs')}　整轮 ${col('totalMs')}`);
    }
    const slow = recs.filter((r) => r.kind === 'user' && r.replyMs > 5000).length;
    const users = recs.filter((r) => r.kind === 'user').length;
    if (users) console.log(`用户消息 ${users} 轮里，${slow} 轮超过 5 秒才有第一条回复。`);
  },

  async stop() {
    const p = pid();
    if (!p) return console.log('没有在运行');
    process.kill(p, 'SIGTERM');
    // 守护进程会先把正在进行的对话轮次做完再退出，这里等它真正退出
    const deadline = Date.now() + 100_000;
    while (pid() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300));
    if (pid()) { try { process.kill(p, 'SIGKILL'); } catch { /* 已退出 */ } }
    fs.rmSync(paths.pid, { force: true });
    console.log(`已停止（pid ${p}）`);
  },

  async restart() {
    await commands.stop();
    await commands.start();
  },

  status() {
    const p = pid();
    console.log(p ? `运行中（pid ${p}）` : '未运行');
    let running = '';
    try { running = fs.readFileSync(paths.version, 'utf8').trim().slice(0, 7); } catch { /* 没有记录 */ }
    console.log(`本机版本：${version()}${p && running && running !== version() ? `（守护进程还在跑 ${running}，空闲后自动切换）` : ''}`);
    console.log(`配置目录：${HOME}`);
    try { if (loadConfig().feishu.allowedOpenIds.length === 0) console.log(p ? `还没有 owner。认领码：${claimCode()}（在飞书 / Lark 里把它发给 bot，发的人就成为 owner）` : '还没有 owner：启动后会给出认领码。'); } catch { /* 配置读不了 */ }
    try {
      const s = JSON.parse(fs.readFileSync(paths.state, 'utf8'));
      if ((s.scopeMissing || []).length) console.log(missingText(missingScopes([]).filter((x) => s.scopeMissing.includes(x.scope))));
      else if (p && s.scopeMissing) console.log('应用权限：齐全');
      const tasks = Object.values(s.tasks || {}).slice(-10);
      for (const t of tasks) console.log(`  ${t.id} [${t.status}${t.status !== 'running' && !t.closedAt && s.closeSince ? '·待关闭' : ''}] ${t.title}（${t.engine} · ${t.cwd}）`);
    } catch { /* 还没有状态 */ }
  },

  logs() {
    const n = Number(process.argv[3]) || 40;
    try { console.log(fs.readFileSync(paths.log, 'utf8').split('\n').slice(-n).join('\n')); } catch { console.log('还没有日志'); }
  },

  /** 临时预览：botproxy preview <端口|目录|文件> [分钟，默认 15]；botproxy preview stop 关掉全部。 */
  async preview() {
    const target = process.argv[3];
    if (!target) { console.log('用法：botproxy preview <端口|目录|文件> [分钟，默认 15]　|　botproxy preview stop'); process.exit(1); }
    if (target === 'stop') { console.log(`已关闭 ${stopPreviews()} 个预览`); return; }
    const minutes = Number(process.argv[4]) || 15;
    try {
      const o = await startPreview(SELF, target, minutes);
      console.log(`预览地址：${o.url}\n有效期 ${minutes} 分钟，到时自动关闭。任何拿到这个地址的人在有效期内都能打开。`);
    } catch (e) { console.error(`预览没有建好：${e.message}`); process.exit(1); }
  },
  async 'preview-run'() {
    await runPreview({ id: process.argv[3], target: process.argv[4], minutes: Number(process.argv[5]) || 15 });
  },

  /** 子代理请求确认：botproxy ask "要做什么、为什么"。等到 router 或用户答复为止，输出同意或拒绝和原因；拒绝时退出码 2。 */
  async ask() {
    const a = await askApproval(process.argv.slice(3).join(' '));
    console.log(askResult(a));
    if (!a.allow) process.exitCode = 2;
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
  console.log('用法：botproxy <init|start|stop|restart|update|status|logs [n]|preview <端口|目录> [分钟]|ask "要做什么、为什么"|run|chat|install-skill>');
  process.exit(cmd ? 1 : 0);
}
await commands[cmd]();
