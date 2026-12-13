// 会话前缀：系统提示词、工具、模型等启动参数。它们变了以后再续接旧会话，提示缓存整段失效，要按新前缀把全部历史重写一遍缓存。
// 这里放判断前缀变没变用的指纹，以及换新会话时不续接旧会话、直接从会话记录里取对话写摘要用的工具函数。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 把影响缓存前缀的各部分（字符串原样，其余按 JSON）哈希成一个短串。 */
export function prefixFingerprint(...parts) {
  const h = createHash('sha256');
  for (const p of parts) h.update(typeof p === 'string' ? p : JSON.stringify(p) ?? '').update('\0');
  return h.digest('hex').slice(0, 16);
}

const digests = new Map();
/** 文件内容的短哈希（同一进程里只读一次；读不到为 ''）。 */
export function fileDigest(file) {
  if (!digests.has(file)) {
    let d = '';
    try { d = createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16); } catch { /* 读不到 */ }
    digests.set(file, d);
  }
  return digests.get(file);
}

/** 「提示词变了就换新会话」的门槛（上下文 token 数）：没配置用缺省值，0 或非法值 = 关掉。 */
export function promptChangeMin(section, fallback) {
  const v = section?.promptChangeMinContext;
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 会话记录文件：claude 把每个会话存成 <配置目录>/projects/<工作目录改写>/<会话 id>.jsonl。
 * 先按工作目录直接找，找不到再在 projects 下各目录里找。找不到返回 ''。
 */
export function findTranscript(sid, cwd = '') {
  if (!/^[\w-]{8,}$/.test(String(sid || ''))) return '';
  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  const name = `${sid}.jsonl`;
  if (cwd) {
    const f = path.join(root, String(cwd).replace(/[^a-zA-Z0-9]/g, '-'), name);
    if (fs.existsSync(f)) return f;
  }
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return ''; }
  for (const d of dirs) {
    const f = path.join(root, d, name);
    if (fs.existsSync(f)) return f;
  }
  return '';
}

/** 一条消息里的文字：文本原样，工具调用只记名字，工具结果和思考过程不要。 */
function messageText(msg) {
  const c = msg?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((b) => (b?.type === 'text' ? b.text || '' : b?.type === 'tool_use' ? `（调用工具 ${b.name || ''}）` : '')).filter(Boolean).join('\n');
}

/**
 * 从会话记录的末尾取最近的对话，按时间顺序拼成文字，供写交接摘要用（不续接旧会话、不经过它的缓存）。
 * 每条最多 perMsg 字；输入末尾每轮都附带的状态块（从 cutAt 开始的部分）去掉；总共最多 maxChars 字，超出时丢掉较早的。
 * 只读文件末尾 readBytes 字节。读不到返回 ''。
 */
export function transcriptTail(file, { maxChars = 30000, perMsg = 2000, readBytes = 4 << 20, cutAt = '\n\n【当前项目】', labels = ['输入', '回复'] } = {}) {
  let text;
  let partial = false;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - readBytes);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString('utf8');
      partial = start > 0;
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
  const lines = text.split('\n');
  if (partial) lines.shift(); // 从中间读起，第一行不完整
  const turns = [];
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if ((e?.type !== 'user' && e?.type !== 'assistant') || e.isMeta || e.isSidechain) continue;
    let t = messageText(e.message).trim();
    if (!t) continue;
    if (e.type === 'user' && cutAt) { const i = t.indexOf(cutAt); if (i >= 0) t = t.slice(0, i).trim(); }
    if (!t) continue;
    if (t.length > perMsg) t = `${t.slice(0, perMsg)}…（截断）`;
    turns.push(`〔${e.type === 'user' ? labels[0] : labels[1]}〕${t}`);
  }
  const out = [];
  let n = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (n + turns[i].length > maxChars && out.length) break;
    out.unshift(turns[i]);
    n += turns[i].length + 2;
  }
  return out.join('\n\n').slice(-maxChars);
}
