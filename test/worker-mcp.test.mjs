import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverMcp, mcpRules } from '../src/worker-mcp.mjs';

// 探测只能找到这个假 claude。它不读本机配置，也不启动任何 MCP 服务。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-mcp-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
fs.writeFileSync(path.join(tmp, 'claude'), `#!${process.execPath}
let count = 0;
const reply = (request_id, response) => console.log(JSON.stringify({
  type: 'control_response', response: { request_id, subtype: 'success', response },
}));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { type, request_id, request } = JSON.parse(line);
  if (type !== 'control_request') process.exit(1);
  if (request.subtype === 'initialize') return reply(request_id, {});
  if (request.subtype !== 'mcp_status') process.exit(2);
  if (process.env.MODE === 'broken') return console.log('{');
  if (process.env.MODE === 'missing') return reply(request_id, {});
  if (process.env.MODE === 'hang') return;
  if (process.env.MODE === 'exit') process.exit(1);
  const status = ++count < 2 ? 'pending' : 'connected';
  reply(request_id, { mcpServers: [{ name: 'new', status, args: process.argv.slice(2) }] });
});
`, { mode: 0o755 });
const probe = (mode, extra = {}) => discoverMcp({
  cwd: tmp, env: { PATH: tmp, MODE: mode }, settle: 0, interval: 10, timeout: 1500, ...extra,
});

test('异步探测等待连接并沿用 MCP 来源，不续接会话、不执行用户指令', async () => {
  const sources = ['--mcp-config', 'a.json', 'b.json', '--setting-sources=user', '--plugin-dir', 'p', '--strict-mcp-config'];
  const [server] = await probe('ok', { args: ['--resume', 'old', ...sources, '--allowedTools', 'Bash'] });
  assert.equal(server.status, 'connected');
  assert.deepEqual(server.args.slice(-sources.length), sources);
  assert.ok(!server.args.includes('--resume') && !server.args.includes('Bash'));
});

test('探测报错、响应损坏、无数据、超时、被取消时都不授权', async () => {
  for (const mode of ['broken', 'missing', 'exit']) assert.deepEqual(await probe(mode), []);
  assert.deepEqual(await probe('hang', { timeout: 100 }), []);
  assert.deepEqual(await probe('hang', { signal: AbortSignal.abort() }), []);
  assert.deepEqual(await probe('ok', { cwd: path.join(tmp, 'missing') }), []);
  for (const readOnly of [true, false]) assert.deepEqual(mcpRules([], readOnly), { allow: [], deny: ['mcp__*'], mcpServers: {} });
});

test('Claude 各种来源使用相同的连接判定，失败、禁用、待授权和超时服务都不放行', () => {
  const servers = ['local', 'project', 'user', 'plugin:foo:bar', 'claude.ai Docs'].map(name => ({ name, status: 'connected' }));
  for (const status of ['failed', 'needs-auth', 'pending', 'disabled']) servers.push({ name: status, status });
  const { allow, deny } = mcpRules(servers, false);
  assert.deepEqual(allow, ['mcp__claude_ai_Docs__*', 'mcp__local__*', 'mcp__plugin_foo_bar__*', 'mcp__project__*', 'mcp__user__*']);
  assert.deepEqual(deny, ['mcp__disabled__*', 'mcp__failed__*', 'mcp__needs-auth__*', 'mcp__pending__*']);
});

test('严格按布尔只读标记逐个授权，工具名不能推断权限，保持 55 个只读工具可用', () => {
  const tools = Array.from({ length: 53 }, (_, i) => ({ name: 'Read' + i, annotations: { readOnly: true } }));
  tools.push({ name: 'ListTeams', annotations: { readOnlyHint: true } }, { name: 'Suggest', annotations: { readOnly: true } },
    { name: 'GetOrCreate', annotations: { readOnlyHint: false } }, { name: 'ListUnmarked' },
    { name: 'Search', annotations: { readOnly: 'true' } }, { name: 'CreateIssue', annotations: {} });
  const { allow, deny } = mcpRules([{ name: 'linear', status: 'connected', tools }], true);
  assert.equal(allow.length, 55);
  assert.ok(allow.includes('mcp__linear__ListTeams') && allow.includes('mcp__linear__Suggest'));
  assert.ok(!allow.some(t => t.includes('*')));
  assert.deepEqual(deny, ['mcp__linear__CreateIssue', 'mcp__linear__GetOrCreate', 'mcp__linear__ListUnmarked', 'mcp__linear__Search']);
});

test('服务名或工具名规范化冲突时拒绝优先，损坏的工具清单不扩大权限', () => {
  const safe = { name: 'ok', annotations: { readOnly: true } };
  const server = { status: 'connected', config: { command: 'stdio' }, tools: [safe] };
  const { allow, deny, mcpServers } = mcpRules([
    { ...server, name: 'a.b' }, { ...server, name: 'a_b' },
    { ...server, name: 'bad', tools: [safe, null] },
    { ...server, name: 'good', tools: [safe, { ...safe, name: 'use.me' }, { name: 'use_me' }] },
    { ...server, name: 'unknown', config: undefined },
  ], true, true);
  assert.deepEqual(allow, ['mcp__good__ok']);
  assert.deepEqual(deny, ['mcp__a_b__*', 'mcp__bad__*', 'mcp__good__use_me', 'mcp__unknown__*']);
  assert.deepEqual(mcpServers, { good: server.config });
});
