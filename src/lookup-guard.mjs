// 查询小兵（lookup）的密钥检查：和任务那条路（classifyApproval）一样，读密钥 / 凭据文件的一律拦下。
// 小兵的 Read / Glob / Grep 是预先放行的（工作目录里的读取 claude 本来也不来问），Bash 也可能被 claude 自己判成只读而不来问，
// 所以本文件另挂成 PreToolUse hook：claude 每次调用这几个工具前先运行它，退出码 2 = 拦下，stderr 的原因交给小兵。
// 经确认通道来的 Bash 由 workers.lookupApproval 再查一遍。
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classifyApproval } from './approval.mjs';

/** 小兵的这次工具调用会读到密钥 / 凭据（任务那条路会上报的）时返回原因，否则 ''。 */
export function lookupGuard(tool, input, { cwd, home } = {}) {
  const r = classifyApproval(tool, input, { cwd, mode: 'read', home });
  return r.verdict === 'escalate' ? r.reason : '';
}

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
/** 给 claude --settings 的 hook 配置（JSON 串）。home：botproxy 的状态目录，用来认它自己的配置文件。 */
export function lookupHookSettings(home) {
  const command = [process.execPath, fileURLToPath(import.meta.url), home || ''].map(q).join(' ');
  return JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Read|Glob|Grep|Bash', hooks: [{ type: 'command', command }] }] } });
}

export const denyText = (why) => `这是只读查询，这个操作被拒绝：${why}。不要读密钥或凭据文件，换别的办法；做不到就在结果里说明还差什么。`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let s = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { s += d; });
  process.stdin.on('end', () => {
    let why;
    try {
      const j = JSON.parse(s);
      why = lookupGuard(j.tool_name, j.tool_input, { cwd: j.cwd, home: process.argv[2] });
    } catch (e) {
      why = `密钥检查出错（${e.message}），按拦下处理`;
    }
    if (why) { process.stderr.write(denyText(why)); process.exitCode = 2; }
  });
}
