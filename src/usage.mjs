// Claude 订阅的周额度：router 每轮的输入里带一行【周额度】，并在跨过阈值时提醒 owner。
//
// 取数：`claude -p "/usage" --output-format stream-json --verbose --no-session-persistence`。/usage 是 claude 的本地命令，
// 不调模型、不花额度（实测 0 token、约 1.2 秒），结构化结果在 assistant 事件的 usage_report.rate_limits 里。
// 这是实验性字段，解析处处容错：缺字段、格式变了都只当作「这次没取到」，不抛错。
// 取不到时退回读 ~/.claude.json 里 claude 自己缓存的 cachedUsageUtilization（只取这一段），用 fetchedAtMs 标明多旧。
//
// 不设定时器：只在 router 组装一轮输入时看一眼，数据旧了就在后台刷新一次供下一轮用（同一时间只有一个刷新），
// 绝不让这一轮等它；bot 没有对话时完全不取。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paths } from './config.mjs';

export const USAGE_DEFAULTS = { refreshMin: 5, alertAt: [75, 90], timeoutSec: 30, timeZone: '' };
export const CLAUDE_STATE_FILE = path.join(os.homedir(), '.claude.json');

/** 配置里的周额度功能开着没有（usage.refreshMin 为 0 = 整个关掉）。 */
export const usageEnabled = (cfg) => Number(cfg?.usage?.refreshMin ?? USAGE_DEFAULTS.refreshMin) > 0;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === 'string' && v ? v : '');

// ---- 解析 ----

/** 一条限额 → { kind, group, percent, resetsAt, model }；没有百分比的丢掉。 */
function normLimit(l) {
  if (!l || typeof l !== 'object') return null;
  const percent = num(l.percent) ?? num(l.utilization);
  if (percent === null) return null;
  const scope = l.scope && typeof l.scope === 'object' ? l.scope : {};
  const nameOf = (x) => (x && typeof x === 'object' ? str(x.display_name) : '');
  // model：这一项限额针对的模型名（没有就用 surface 的名字），weekly_all 为空
  return { kind: str(l.kind), group: str(l.group), percent, resetsAt: str(l.resets_at), model: nameOf(scope.model) || nameOf(scope.surface) };
}

/**
 * /usage 的 usage_report.rate_limits（或 ~/.claude.json 缓存里的 utilization，结构相同）
 * → { limits, extraUsage: true | false | null(不知道) }；一条可用的限额都没有时返回 null。
 */
export function normalizeRateLimits(rl) {
  if (!rl || typeof rl !== 'object') return null;
  const limits = (Array.isArray(rl.limits) ? rl.limits : []).map(normLimit).filter(Boolean);
  if (!limits.length) return null;
  const eu = rl.extra_usage;
  const extraUsage = eu && typeof eu === 'object' && typeof eu.is_enabled === 'boolean' ? eu.is_enabled : null;
  return { limits, extraUsage };
}

/** 从 /usage 的 stream-json 输出里找带 usage_report 的事件。 */
export function parseUsageStream(text) {
  for (const line of String(text || '').split('\n')) {
    if (!line.includes('usage_report')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    const r = normalizeRateLimits(ev?.usage_report?.rate_limits);
    if (r) return r;
  }
  return null;
}

// ---- 取数 ----

/** 实时取一次：起 `claude -p "/usage"`，返回 { limits, extraUsage, fetchedAt, source: 'live' }，取不到就抛错。 */
export function fetchLiveUsage({ timeoutSec = USAGE_DEFAULTS.timeoutSec, cwd = paths.routerCwd } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('claude', ['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { reject(e); return; }
    let out = '';
    let err = '';
    let done = false;
    const finish = (e, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (e) reject(e); else resolve(v);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      finish(new Error(`超时（${timeoutSec}s）`));
    }, timeoutSec * 1000);
    child.stdout.on('data', (d) => { if (out.length < 4e6) out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-1000); });
    child.on('error', (e) => finish(e));
    child.on('close', (code) => {
      const r = parseUsageStream(out);
      if (r) finish(null, { ...r, fetchedAt: Date.now(), source: 'live' });
      else finish(new Error(err.trim().slice(-200) || `退出码 ${code}，输出里没有 usage_report`));
    });
  });
}

/** 退路：claude 自己缓存在 ~/.claude.json 里的那份（只取 cachedUsageUtilization），{ …, fetchedAt, source: 'cache' } 或 null。 */
export async function readCachedUsage(file = CLAUDE_STATE_FILE) {
  let c;
  try { c = JSON.parse(await fs.promises.readFile(file, 'utf8'))?.cachedUsageUtilization; } catch { return null; }
  if (!c || typeof c !== 'object') return null;
  const r = normalizeRateLimits(c.utilization);
  const at = num(c.fetchedAtMs);
  return r && at ? { ...r, fetchedAt: at, source: 'cache' } : null;
}

// ---- 显示 ----

let defaultTimeZone = ''; // UsageMeter 按配置设置；撞限提示（claude-proc / workers 里）也用它

/** 「12-20 02:00」：按时区（空 = 本机时区）。四舍五入到分钟：服务器给的重置时间在整点前后几百毫秒浮动。 */
export function fmtTime(ms, timeZone = defaultTimeZone) {
  const d = new Date(Math.round(ms / 60000) * 60000);
  const pad = (n) => String(n).padStart(2, '0');
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: timeZone || undefined, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(d).map((x) => [x.type, x.value]));
    return `${p.month}-${p.day} ${p.hour}:${p.minute}`;
  } catch { // 时区写错了：退回本机时区
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
}

/** 数据有多旧。 */
export function fmtAge(ms) {
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 1) return '刚取的数据';
  if (m < 60) return `${m} 分钟前的数据`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} 小时前的数据` : `${Math.floor(h / 24)} 天前的数据`;
}

/** 一条限额叫什么：全部模型 / 模型名 / 5 小时窗口 / 原样的 kind。 */
export function limitLabel(l) {
  let name;
  if (l.kind === 'weekly_all') name = '全部模型';
  else if (l.model) name = l.model;
  else if (/session|five_hour/.test(l.kind)) name = '5 小时窗口';
  else if (l.kind === 'weekly_scoped') name = '部分模型';
  else name = l.kind || '其他';
  return /[A-Za-z0-9)]$/.test(name) ? `${name} ` : name; // 「Fable 已用」「全部模型已用」
}

/**
 * 【周额度】那一行，例如「【周额度】全部模型已用 27%，Fable 已用 49%，12-20 02:00 重置；额外用量未开启（3 分钟前的数据）」。
 * 没有数据返回空串。
 */
export function usageLine(snap, { now = Date.now(), timeZone = defaultTimeZone } = {}) {
  if (!snap || !Array.isArray(snap.limits) || !snap.limits.length) return '';
  const times = snap.limits.map((l) => Date.parse(l.resetsAt));
  const keys = new Set(times.map((t) => (Number.isFinite(t) ? fmtTime(t, timeZone) : '')));
  const same = keys.size === 1 && !keys.has('');
  const items = snap.limits.map((l, i) => `${limitLabel(l)}已用 ${Math.round(l.percent)}%${!same && Number.isFinite(times[i]) ? `（${fmtTime(times[i], timeZone)} 重置）` : ''}`);
  let line = `【周额度】${items.join('，')}${same ? `，${[...keys][0]} 重置` : ''}`;
  if (times.some((t) => Number.isFinite(t) && t < now)) line += '；这份数据早于上次重置，数字已经不准';
  if (snap.extraUsage === false) line += '；额外用量未开启';
  else if (snap.extraUsage === true) line += '；额外用量已开启';
  const age = fmtAge(now - (num(snap.fetchedAt) ?? now));
  return `${line}（${age}${snap.source === 'cache' ? '，来自 claude 的本地缓存' : ''}）`;
}

// ---- 撞限（stream-json 里的 rate_limit_event）----

const RATE_LIMIT_TYPES = { five_hour: '5 小时', seven_day: '周（全部模型）', seven_day_opus: '周（Opus）', seven_day_sonnet: '周（Sonnet）', overage: '额外用量' };

/** rate_limit_event 的 rate_limit_info 是不是「被拒了」。 */
export const rateLimitHit = (info) => Boolean(info && typeof info === 'object' && info.status === 'rejected');

/** 撞限的说明：哪种额度、何时重置。字段都可能缺（rateLimitType 文档里没有，resetsAt 可能是秒或毫秒）。 */
export function describeRateLimit(info, timeZone = defaultTimeZone) {
  if (!info || typeof info !== 'object') return '';
  const type = RATE_LIMIT_TYPES[info.rateLimitType] || str(info.rateLimitType);
  let at = num(info.resetsAt);
  if (at === null && typeof info.resetsAt === 'string') at = num(Date.parse(info.resetsAt));
  else if (at !== null && at < 1e12) at *= 1000; // 秒
  const why = info.errorCode === 'credits_required' ? '（订阅包含的用量已用完）' : '';
  return `撞到了 Claude 的${type || '用量'}额度上限${why}，${at ? `${fmtTime(at, timeZone)} 重置` : '重置时间未知'}`;
}

// ---- 按需刷新、提醒 ----

/** 同一个重置周期：重置时间取整到小时（服务器每次给的时间在整点前后浮动）。 */
function cycleOf(resetsAt) {
  const t = Date.parse(resetsAt);
  return Number.isFinite(t) ? new Date(Math.round(t / 3600_000) * 3600_000).toISOString() : 'unknown';
}

export class UsageMeter {
  /**
   * cfg：配置里的 usage 段；state：持久状态（最近的数据、提醒记录、没发出去的提醒存在 state.data.usage，跨重启保留）。
   * fetchLive / readCache / now 可以换成假的（测试用）。
   */
  constructor({ cfg = {}, state, fetchLive = fetchLiveUsage, readCache = readCachedUsage, now = Date.now, log = () => {}, cwd } = {}) {
    this.cfg = { ...USAGE_DEFAULTS, ...(cfg || {}) };
    this.state = state;
    this.fetchLive = fetchLive;
    this.readCache = readCache;
    this.now = now;
    this.log = log;
    this.cwd = cwd;
    this.refreshing = null; // 正在进行的刷新
    this.lastTry = 0; // 上次开始刷新的时间（失败了也算，免得每轮都重试）
    this.onAlerts = null; // (chatId) => void：刷新后有提醒待发
    defaultTimeZone = str(this.cfg.timeZone);
  }

  get enabled() { return Number(this.cfg.refreshMin) > 0; }
  get store() { return (this.state.data.usage ||= {}); }
  get snap() { return this.store.snap || null; }

  /** 这一轮输入里的那一行（没有数据时空串）；数据旧了就在后台刷新，不等它。chatId：触发刷新的群，提醒发到那里。 */
  line(chatId) {
    if (!this.enabled) return '';
    this.maybeRefresh(chatId);
    const s = this.snap;
    if (s) return usageLine(s, { now: this.now(), timeZone: this.cfg.timeZone });
    return this.refreshing ? '【周额度】正在读取，这一轮还没有数据' : '';
  }

  /** 内存里的数据超过 refreshMin 分钟（或从没取过），而且离上次尝试也超过这么久。 */
  stale() {
    const ms = Number(this.cfg.refreshMin) * 60_000;
    return this.now() - Math.max(num(this.snap?.fetchedAt) || 0, this.lastTry) >= ms;
  }

  /** 需要就在后台刷新一次；返回这次刷新的 Promise（没刷新返回 null）。同一时间只有一个刷新。 */
  maybeRefresh(chatId) {
    if (!this.enabled || this.refreshing || !this.stale()) return null;
    this.lastTry = this.now();
    const p = new Promise((r) => setImmediate(r)) // 让这一轮先走
      .then(() => this.refresh())
      .catch((e) => { this.log('usage refresh failed:', e.message); return null; })
      .then((snap) => {
        this.refreshing = null;
        if (snap && this.store.pending?.length) {
          try { this.onAlerts?.(chatId); } catch (e) { this.log('usage alert hook failed:', e.message); }
        }
        return snap;
      });
    this.refreshing = p;
    return p;
  }

  /** 取一次：先实时，失败退回 claude 的缓存（比手上的新才用）。有新数据就检查阈值并存盘。 */
  async refresh() {
    let snap = null;
    try { snap = await this.fetchLive({ timeoutSec: Number(this.cfg.timeoutSec) || USAGE_DEFAULTS.timeoutSec, cwd: this.cwd }); } catch (e) {
      this.log(`usage: /usage failed (${e.message}), falling back to claude's cache`);
    }
    if (!Array.isArray(snap?.limits) || !snap.limits.length) {
      snap = null;
      const c = await Promise.resolve().then(() => this.readCache()).catch(() => null);
      if (c && num(c.fetchedAt) > (num(this.snap?.fetchedAt) || 0)) snap = c;
    }
    if (!snap) return null;
    this.store.snap = { limits: snap.limits, extraUsage: snap.extraUsage ?? null, fetchedAt: num(snap.fetchedAt) || this.now(), source: snap.source || 'live' };
    this.checkAlerts(this.store.snap);
    try { this.state.save(); } catch (e) { this.log('usage: state save failed:', e.message); }
    return this.store.snap;
  }

  /** 跨过阈值的限额：同一项、同一阈值在同一个重置周期里只提醒一次。一次刷新的提醒合成一条，放进待发列表。 */
  checkAlerts(snap) {
    const marks = [...new Set((Array.isArray(this.cfg.alertAt) ? this.cfg.alertAt : []).map(Number).filter((n) => n > 0 && n <= 100))].sort((a, b) => a - b);
    if (!marks.length) return [];
    const alerted = (this.store.alerted ||= {});
    const lines = [];
    for (const l of snap.limits) {
      if (Date.parse(l.resetsAt) < this.now()) continue; // 上个周期的旧数据（比如退回读到的旧缓存）：不提醒
      const cycle = cycleOf(l.resetsAt);
      const id = `${l.kind}|${l.model}`;
      const hit = marks.filter((m) => l.percent >= m && alerted[`${id}@${m}`] !== cycle);
      if (!hit.length) continue;
      for (const m of hit) alerted[`${id}@${m}`] = cycle;
      const t = Date.parse(l.resetsAt);
      lines.push(`${limitLabel(l)}已用 ${Math.round(l.percent)}%，超过 ${Math.max(...hit)}%${Number.isFinite(t) ? `，${fmtTime(t, this.cfg.timeZone)} 重置` : ''}`);
    }
    // 早就过了重置时间的记录没用了
    for (const [k, c] of Object.entries(alerted)) if (Date.parse(c) < this.now() - 8 * 86400_000) delete alerted[k];
    if (!lines.length) return [];
    const tail = snap.extraUsage === false ? '\n额外用量没有开启：用完就要等重置。' : '';
    const text = `⚠️ Claude 额度提醒：${lines.join('；')}。${tail}`;
    (this.store.pending ||= []).push(text);
    return [text];
  }

  /** 取走待发的提醒（发送失败时用 putBack 放回去）。 */
  takeAlerts() {
    const list = this.store.pending || [];
    if (!list.length) return [];
    this.store.pending = [];
    try { this.state.save(); } catch { /* 下次存 */ }
    return list;
  }

  putBack(list) {
    this.store.pending = [...list, ...(this.store.pending || [])];
    try { this.state.save(); } catch { /* 下次存 */ }
  }
}
