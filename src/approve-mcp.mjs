#!/usr/bin/env node
// 子任务（claude -p）的权限确认工具：一个最小的 stdio MCP 服务。
// claude 遇到没有预先放行的操作时调用 `approve`，这里把请求转给 botproxy 守护进程
// （经它交给 router 决定），等到答复后再返回允许 / 拒绝。
import http from 'node:http';
import readline from 'node:readline';

const SOCKET = process.env.BOTPROXY_SOCKET;
const TASK_ID = process.env.BOTPROXY_TASK_ID;

function askDaemon(body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = http.request(
      { socketPath: SOCKET, path: '/approve', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } },
      (res) => {
        let out = '';
        res.on('data', (d) => { out += d; });
        res.on('end', () => {
          try { resolve(JSON.parse(out)); } catch { resolve({ allow: false, message: 'botproxy 返回了无法解析的答复' }); }
        });
      },
    );
    req.on('error', (e) => resolve({ allow: false, message: `联系不上 botproxy：${e.message}` }));
    req.end(data);
  });
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

const TOOL = {
  name: 'approve',
  description: 'Ask the user (via botproxy router) whether a tool call may proceed.',
  inputSchema: {
    type: 'object',
    properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
    required: ['tool_name', 'input'],
  },
};

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined) return; // 通知，不用回
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'botproxy', version: '0.1.0' } } });
  }
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: [TOOL] } });
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/call') {
    const a = params?.arguments || {};
    const answer = await askDaemon({ taskId: TASK_ID, tool: a.tool_name, input: a.input });
    const decision = answer.allow
      ? { behavior: 'allow', updatedInput: a.input }
      : { behavior: 'deny', message: answer.message || '用户没有同意这个操作' };
    return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(decision) }] } });
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } });
});
