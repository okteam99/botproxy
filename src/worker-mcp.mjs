// 让和任务同一 cwd 的 Claude 自己解析配置、worktree 归属、审批、禁用和插件。
// 只发 Agent SDK 的控制请求，不发 user 消息、不调用模型，也不把响应（可能有凭据）写进日志。
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from './worktree.mjs';

// worker.claudeArgs 也可指定配置来源。不能把用户消息、--resume 或工具授权带进探测。
function sourceArgs(args) {
  const result = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i].split('=')[0];
    if (['--strict-mcp-config', '--bare', '--restricted'].includes(flag)) result.push(flag);
    if (!['--mcp-config', '--plugin-dir', '--settings', '--setting-sources', '--add-dir'].includes(flag)) continue;
    result.push(args[i]);
    if (args[i] !== flag) continue;
    if (args[i + 1] !== undefined) result.push(args[++i]);
    if (flag === '--mcp-config' || flag === '--add-dir') {
      while (i + 1 < args.length && !args[i + 1].startsWith('-')) result.push(args[++i]);
    }
  }
  return result;
}

export function discoverMcp({ cwd, env, signal, timeout = 5000, interval = 200, settle = 800, args = [] }) {
  return new Promise((resolve) => {
    const child = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--verbose', '--no-session-persistence', ...sourceArgs(args)], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    const lines = createInterface({ input: child.stdout });
    let last = [], poll, first, reap, done = false;
    const timer = setTimeout(() => finish(last), timeout);
    const abort = () => finish([]);
    function finish(servers) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(poll);
      signal?.removeEventListener('abort', abort);
      lines.close();
      child.stdin.end();
      // 正常 EOF 让 Claude 清理 stdio 服务。探测卡住时回收整个进程组。
      reap = setTimeout(() => {
        if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已退出 */ }
      }, 1000);
      reap.unref();
      resolve(servers);
    }
    const send = (subtype) => child.stdin.write(JSON.stringify({
      type: 'control_request', request_id: subtype, request: { subtype },
    }) + '\n');
    child.on('error', abort);
    child.once('close', () => { abort(); clearTimeout(reap); });
    child.stdin.on('error', abort);
    lines.on('error', abort);
    signal?.addEventListener('abort', abort, { once: true });
    lines.on('line', (line) => {
      if (done) return;
      let event;
      try { event = JSON.parse(line); } catch { return abort(); }
      if (event?.type !== 'control_response') return;
      const res = event.response;
      if (res?.subtype !== 'success') return abort();
      if (res.request_id === 'initialize') return send('mcp_status');
      if (res.request_id !== 'mcp_status') return;
      const servers = res.response?.mcpServers;
      if (!Array.isArray(servers) || servers.some(s => !s || typeof s.name !== 'string')) return abort();
      last = servers;
      // claude.ai 连接器比本地配置稍晚出现。超时也只采用最后一次完整响应中已连上的服务。
      first ??= Date.now();
      if (Date.now() - first >= settle && !servers.some(s => s.status === 'pending')) return finish(last);
      poll = setTimeout(() => send('mcp_status'), interval);
    });
    if (signal?.aborted) abort();
    else send('initialize');
  }).catch(() => []);
}

// 和 Claude 暴露给模型的工具名一致，规则中不能带有来自配置的通配符、逗号等。
const normalize = (s) => s.replace(/[^a-zA-Z0-9_-]/g, '_');
const stringMap = (v) => v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => typeof x === 'string');

function usableConfig(config) {
  if (!config) return false;
  if (config.type === 'stdio' || !config.type) {
    return typeof config.command === 'string' && config.command &&
      (!config.args || (Array.isArray(config.args) && config.args.every(a => typeof a === 'string')));
  }
  return ['http', 'sse', 'ws', 'claudeai-proxy'].includes(config.type) && typeof config.url === 'string' && config.url;
}

/** Claude 的 mcp_status 把 MCP annotations.readOnlyHint 映射为 annotations.readOnly。 */
export function mcpRules(servers, readOnly, strict) {
  const allow = new Set(), deny = new Set(), configs = new Map();
  const byName = new Map();
  for (const server of servers) {
    const name = normalize(server.name);
    // 规范化后撞名时禁用，避免把一个服务的授权给另一个。
    byName.set(name, byName.has(name) ? null : server);
  }
  for (const [name, server] of byName) {
    const prefix = `mcp__${name}__`;
    if (!name || server?.status !== 'connected') {
      deny.add(prefix + '*');
      continue;
    }
    if (!readOnly) {
      allow.add(prefix + '*');
      continue;
    }
    const { tools, config } = server;
    if (!Array.isArray(tools) || !tools.length || tools.some(t => !t?.name || typeof t.name !== 'string')
        || (strict && !usableConfig(config))) {
      deny.add(prefix + '*');
      continue;
    }
    const readable = new Set();
    for (const { name, annotations } of tools) {
      const read = (annotations?.readOnlyHint ?? annotations?.readOnly) === true;
      (read ? readable : deny).add(prefix + normalize(name));
    }
    for (const tool of readable) {
      if (deny.has(tool)) continue;
      allow.add(tool);
      if (strict) configs.set(server.name, config);
    }
    if (!readable.size) deny.add(prefix + '*');
  }
  return { allow: [...allow].sort(), deny: allow.size ? [...deny].sort() : ['mcp__*'], mcpServers: Object.fromEntries(configs) };
}

// mcp_status 省略了 stdio 的 env 和远端的 headers。只为已选中的服务补这两个字段，
// 不用原始配置决定是否启用服务。作用域和连接目标都要一致，避免把凭据给同名的另一服务。
function restoreConnectionFields(mcpServers, servers, { cwd, env }) {
  const files = new Map();
  const read = (file) => {
    if (!files.has(file)) {
      try { files.set(file, JSON.parse(fs.readFileSync(file, 'utf8'))); }
      catch { files.set(file, null); }
    }
    return files.get(file);
  };
  let root;
  function original({ name, scope }) {
    if (scope === 'project') {
      for (let dir = fs.realpathSync(cwd); ; dir = path.dirname(dir)) {
        const entry = read(path.join(dir, '.mcp.json'))?.mcpServers?.[name];
        if (entry || dir === path.dirname(dir)) return entry;
      }
    }
    if (scope !== 'user' && scope !== 'local') return;
    const settings = read(path.join(env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json'));
    if (scope === 'user') return settings?.mcpServers?.[name];
    if (!root) {
      try { root = path.dirname(fs.realpathSync(git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'))); }
      catch { root = fs.realpathSync(cwd); }
    }
    return settings?.projects?.[root]?.mcpServers?.[name];
  }
  for (const server of servers) {
    if (!Object.hasOwn(mcpServers, server.name)) continue;
    const config = mcpServers[server.name];
    const raw = original(server);
    if (!raw || (raw.type || 'stdio') !== (config.type || 'stdio')) continue;
    if (config.command && raw.command === config.command && JSON.stringify(raw.args || []) === JSON.stringify(config.args || [])) {
      if (stringMap(raw.env)) mcpServers[server.name] = { ...config, env: raw.env };
    } else if (config.url && config.url === raw.url && stringMap(raw.headers)) {
      mcpServers[server.name] = { ...config, headers: raw.headers };
    }
  }
}

// 严格模式只补回探测到的配置。URL、命令参数可能含凭据，用已取消链接的只读文件描述符传递。
function configFd(mcpServers) {
  fs.accessSync('/dev/fd');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-mcp-'));
  const file = path.join(dir, 'mcp.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ mcpServers }), { mode: 0o600 });
    return fs.openSync(file, 'r');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function spawnWithMcp(args, options, servers, readOnly, strict = false) {
  let fd, rules;
  try {
    rules = mcpRules(servers, readOnly, strict);
    // 给单个 argv 的系统长度限制留出内置工具的空间，避免 E2BIG 让任务根本起不来。
    if (Math.max(rules.allow.join(',').length, rules.deny.join(',').length) > 96_000) throw new Error('MCP rules too long');
    if (Object.keys(rules.mcpServers).length) {
      restoreConnectionFields(rules.mcpServers, servers, options);
      fd = configFd(rules.mcpServers);
    }
  } catch { rules = mcpRules([], readOnly, strict); }
  const final = [...args];
  for (const [flag, tools] of [['--allowedTools', rules.allow], ['--disallowedTools', rules.deny]]) {
    if (!tools.length) continue;
    const i = final.lastIndexOf(flag);
    if (i === -1) final.push(flag, tools.join(','));
    else final[i + 1] += ',' + tools.join(',');
  }
  if (fd !== undefined) final.push('--mcp-config', '/dev/fd/3');
  try {
    return spawn('claude', final, { ...options, stdio: fd === undefined ? options.stdio : [...options.stdio, fd] });
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
