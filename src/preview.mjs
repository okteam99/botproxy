// 临时预览：用 Cloudflare 的免登录隧道（trycloudflare.com）把本机的一个端口或一个目录
// 暴露成公网可访问的临时网址，到时间自动关掉。给在飞书里的用户看页面、设计稿用。
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { HOME } from './config.mjs';

const BIN_DIR = path.join(HOME, 'bin');
const DIR = path.join(HOME, 'previews');

/** 找 cloudflared；没有时在 Linux 上自动下载官方发布的二进制。 */
export function ensureCloudflared() {
  try { return execFileSync('which', ['cloudflared'], { encoding: 'utf8' }).trim(); } catch { /* 没装 */ }
  const local = path.join(BIN_DIR, 'cloudflared');
  if (fs.existsSync(local)) return local;
  if (os.platform() !== 'linux') throw new Error('没有找到 cloudflared。macOS 请先执行：brew install cloudflared');
  const arch = { x64: 'amd64', arm64: 'arm64', arm: 'arm' }[os.arch()];
  if (!arch) throw new Error(`没有找到 cloudflared，也不认识这个架构：${os.arch()}`);
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`;
  execFileSync('curl', ['-fsSL', '--max-time', '120', '-o', `${local}.part`, url], { stdio: ['ignore', 'ignore', 'inherit'] });
  fs.chmodSync(`${local}.part`, 0o755);
  fs.renameSync(`${local}.part`, local);
  return local;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.woff2': 'font/woff2', '.pdf': 'application/pdf' };

/** 只读的静态文件服务，只监听本机。target 是目录或单个文件。返回端口。 */
function serveStatic(target) {
  const stat = fs.statSync(target);
  const root = path.resolve(stat.isDirectory() ? target : path.dirname(target));
  const index = stat.isDirectory() ? 'index.html' : path.basename(target);
  const server = http.createServer((req, res) => {
    let rel;
    try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
    let file = path.join(root, rel);
    if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, file === root ? index : 'index.html');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found'); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

/**
 * 后台进程：起隧道，把网址写进 <id>.json，到时间关掉。由 startPreview 以 detached 方式启动，
 * 所以发起预览的任务结束后隧道还在。
 */
export async function runPreview({ id, target, minutes }) {
  const info = path.join(DIR, `${id}.json`);
  const write = (o) => fs.writeFileSync(info, JSON.stringify(o));
  try {
    const bin = ensureCloudflared();
    const port = /^\d+$/.test(target) ? Number(target) : await serveStatic(target);
    const child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    const stop = () => { try { child.kill('SIGTERM'); } catch { /* 已退出 */ } write({ id, closed: true }); process.exit(0); };
    let found = false;
    const scan = (buf) => {
      const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m && !found) { found = true; write({ id, url: m[0], port, target, pid: process.pid, expiresAt: Date.now() + minutes * 60_000 }); }
    };
    child.stdout.on('data', scan);
    child.stderr.on('data', scan);
    child.on('exit', (code) => { if (!found) write({ id, error: `cloudflared 退出（${code}）` }); process.exit(0); });
    setTimeout(stop, minutes * 60_000);
    process.on('SIGTERM', stop);
  } catch (e) {
    write({ id, error: e.message });
    process.exit(1);
  }
}

/** 启动一个预览，等网址出来后返回 { url, expiresAt }。 */
export async function startPreview(selfPath, target, minutes = 15) {
  if (!/^\d+$/.test(target)) {
    target = path.resolve(target);
    if (!fs.existsSync(target)) throw new Error(`找不到要预览的目录或文件：${target}`);
  }
  if (!(minutes > 0 && minutes <= 120)) throw new Error('有效期要在 1 到 120 分钟之间');
  fs.mkdirSync(DIR, { recursive: true });
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const child = spawn(process.execPath, [selfPath, 'preview-run', id, target, String(minutes)], { detached: true, stdio: 'ignore' });
  child.unref();
  const info = path.join(DIR, `${id}.json`);
  for (let i = 0; i < 300; i++) { // 首次要下载 cloudflared，最多等 150 秒
    await new Promise((r) => setTimeout(r, 500));
    if (!fs.existsSync(info)) continue;
    const o = JSON.parse(fs.readFileSync(info, 'utf8'));
    if (o.error) throw new Error(o.error);
    if (o.url) return o;
  }
  throw new Error('等了 150 秒隧道还没建好');
}

/** 关掉所有还开着的预览。 */
export function stopPreviews() {
  let n = 0;
  if (!fs.existsSync(DIR)) return n;
  for (const f of fs.readdirSync(DIR)) {
    try {
      const o = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
      if (o.pid && !o.closed) { process.kill(o.pid, 'SIGTERM'); n++; }
    } catch { /* 进程已经不在 */ }
    fs.rmSync(path.join(DIR, f), { force: true });
  }
  return n;
}
