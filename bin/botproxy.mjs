#!/usr/bin/env node
import { spawn } from 'node:child_process';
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

const commands = {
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
    if (pid()) return console.log(`已在运行（pid ${pid()}）`);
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
    console.log(`已启动（pid ${child.pid}）。日志：${paths.log}`);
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
  console.log('用法：botproxy <init|start|stop|restart|status|logs [n]|run|chat|install-skill>');
  process.exit(cmd ? 1 : 0);
}
await commands[cmd]();
