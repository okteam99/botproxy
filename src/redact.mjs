/**
 * 给 Lark SDK 用的日志器：输出方式和 SDK 自带的 defaultLogger 一样（error 走 console.log，其余走同名 console 方法），
 * 但打印前先去掉凭据。SDK 拿 tenant token 失败时会把整个 AxiosError 交给日志器，里面的 config.data 带着 app_secret。
 */

const MASK = '[REDACTED]';
const KEY_PATTERNS = [
  // "app_secret":"xxx" / app_secret=xxx / appSecret: 'xxx'（也覆盖 JSON 字符串、querystring、util.inspect 的输出）
  /((?:app_secret|appSecret|tenant_access_token|tenantAccessToken|app_access_token|appAccessToken)\\?["']?\s*[:=]\s*\\?["']?)([^"'\\&,\s}\]]+)/gi,
  // Authorization: Bearer xxx
  /(authorization\\?["']?\s*[:=]\s*\\?["']?)((?:Bearer\s+)?[^"'\\,\s}\]]+)/gi,
];
const BEARER = /(Bearer\s+)[\w.\-~+/=]+/g;
const SENSITIVE_KEY = /^(app_?secret|tenant_?access_?token|app_?access_?token|authorization)$/i;

/** 把字符串里的凭据值换成 [REDACTED]；secrets 里列出的原值也一律涂掉。 */
export function redactString(s, secrets = []) {
  let out = String(s);
  for (const v of secrets) if (v && String(v).length >= 4) out = out.split(String(v)).join(MASK);
  for (const re of KEY_PATTERNS) out = out.replace(re, `$1${MASK}`);
  return out.replace(BEARER, `$1${MASK}`);
}

/**
 * 深拷贝出一份可以安全打印的值：
 * - 去掉 request、headers（任何层级），config 下的 data，response 下的 config；
 * - Error 换成普通对象，保留 name / message / stack / code 等；
 * - 所有字符串过一遍 redactString。
 */
export function sanitize(value, secrets = [], seen = new WeakMap(), depth = 0) {
  if (typeof value === 'string') return redactString(value, secrets);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  if (depth > 8) return '[Object]';
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
  const out = Array.isArray(value) ? [] : {};
  seen.set(value, out);
  if (Array.isArray(value)) {
    for (const v of value) out.push(sanitize(v, secrets, seen, depth + 1));
    return out;
  }
  if (value instanceof Error) {
    for (const k of ['name', 'message', 'code', 'status', 'stack']) {
      if (value[k] !== undefined) out[k] = sanitize(value[k], secrets, seen, depth + 1);
    }
  }
  for (const [k, v] of Object.entries(value)) {
    if (k === 'request' || k === 'headers' || k === '_header') continue;
    if (k === 'toJSON' || typeof v === 'function') continue;
    if (SENSITIVE_KEY.test(k) && v != null && typeof v !== 'object') { out[k] = MASK; continue; }
    if (k === 'config' && v && typeof v === 'object') {
      const { data, headers, ...rest } = v; // eslint-disable-line no-unused-vars
      out[k] = sanitize(rest, secrets, seen, depth + 1);
      continue;
    }
    if (k === 'response' && v && typeof v === 'object') {
      const { config, request, headers, ...rest } = v; // eslint-disable-line no-unused-vars
      out[k] = sanitize(rest, secrets, seen, depth + 1);
      continue;
    }
    out[k] = sanitize(v, secrets, seen, depth + 1);
  }
  return out;
}

/** 生成 SDK 的 logger（error/warn/info/debug/trace）。级别过滤仍由 SDK 按 loggerLevel 做。 */
export function safeLarkLogger({ secrets = [], out = console } = {}) {
  const wrap = (method, tag) => (...msg) => out[method](tag, ...msg.map((m) => sanitize(m, secrets)));
  return {
    error: wrap('log', '[error]:'),
    warn: wrap('warn', '[warn]:'),
    info: wrap('info', '[info]:'),
    debug: wrap('debug', '[debug]:'),
    trace: wrap('trace', '[trace]:'),
  };
}
