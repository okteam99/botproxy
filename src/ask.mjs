// 子代理请求确认：`botproxy ask "要做什么、为什么"`。
// 把请求经本机 unix socket 交给 botproxy 守护进程（workers.mjs 的 listen），一直等到 router 或用户答复。
// 任务号和 socket 路径由守护进程启动子任务时放在环境变量里（BOTPROXY_TASK_ID / BOTPROXY_SOCKET）。
import http from 'node:http';

/** 发出请求并等答复：{ allow, message }。连不上、答复看不懂都按拒绝处理，原因写在 message 里。 */
export function askApproval(text, { socket = process.env.BOTPROXY_SOCKET, taskId = process.env.BOTPROXY_TASK_ID } = {}) {
  if (!String(text ?? '').trim()) return Promise.resolve({ allow: false, message: '没有写要做什么、为什么。用法：botproxy ask "要做什么、为什么"' });
  if (!socket || !taskId) return Promise.resolve({ allow: false, message: '只能在 botproxy 派出的任务里请求确认（环境里没有 BOTPROXY_SOCKET / BOTPROXY_TASK_ID）' });
  return new Promise((resolve) => {
    const data = JSON.stringify({ taskId, text: String(text) });
    const req = http.request(
      { socketPath: socket, path: '/ask', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } },
      (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => {
          try {
            const a = JSON.parse(body);
            resolve({ allow: a.allow === true, message: String(a.message || '') });
          } catch { resolve({ allow: false, message: '确认通道的答复无法识别' }); }
        });
      },
    );
    req.on('error', (e) => resolve({ allow: false, message: `连不上确认通道：${e.message}` }));
    req.end(data);
  });
}

/** 答复写成给子代理看的一行。 */
export function askResult({ allow, message }) {
  if (allow) return `同意${message ? `：${message}` : ''}。可以做了，只做你说明里写的那件事。`;
  return `拒绝：${message || '没有说明原因'}。不要做这件事；换一种做法，或者停下来在结果里汇报。`;
}
