// 只记当前任务 Bash 调用里的启动线索。不要把 ps、lsof、kill 等命令看到的 PID 或端口当成归属证明。
import { redactString } from './redact.mjs';

function launch(input) {
  const command = String(input.command || '').trim();
  // 常见的「切目录 && 启服务 & echo $!」。有管道、命令替换或多段后台命令时不推断 PID。
  const cmd = command.replace(/^cd\s+[^;&|\n]+&&\s*/, '');
  const background = cmd.match(/^(.*?)(?<![>&])&(?![>&])\s*([\s\S]*)$/);
  const start = (background ? background[1] : cmd).trim();
  if (!start || /[;&|`\n]|\$\(/.test(start.replace(/>&\d/g, ''))) return;
  const program = start.replace(/^(?:(?:nohup|setsid|exec|env|\w+=\S+)\s+)+/, '');
  if (/^(?:ps|pgrep|lsof|ss|netstat|kill|pkill|killall|grep|rg|echo|cat|curl|tail)\b/.test(program)) return;
  const http = program.match(/^python[\d.]*\s+-m\s+http\.server\s+(\d+)\b/);
  const forward = program.match(/^kubectl\b.*\bport-forward\b.*?\s(\d+):\d+/);
  const server = http || forward || /^(?:(?:npm|pnpm|yarn|bun) (?:run )?(?:dev|start|serve|preview)|(?:npx )?(?:vite|next dev|http-server|serve)|(?:node|python[\d.]*)\s+\S+\.(?:[cm]?js|py))\b/.test(program);
  if (!input.run_in_background && !background && !server) return;
  const port = http?.[1] || forward?.[1] || start.match(/(?:^|\s)(?:--port[= ]|-p |PORT=)["']?(\d{1,5})\b/)?.[1];
  // 只在命令明确打印了刚启动的后台 PID 时读这个数字，不转发工具结果原文。
  const echoPid = /^echo\s+["']?(?:pid[=: ]\s*)?\$!["']?\s*$/i.test(background?.[2] || '');
  const summary = redactString(program).replace(/\s+/g, ' ').slice(0, 130);
  return { summary, echoPid, port: port > 0 && port <= 65535 ? port : '' };
}

/** 跨进度检查保留，随任务释放。按 tool_use_id 关联结果，失败的启动不计入记录。 */
export function processHistory() {
  const records = [];
  return {
    use(block) {
      if (block.name !== 'Bash') return;
      const entry = launch(block.input || {});
      if (!entry) return;
      records.push({ ...entry, id: block.id });
      if (records.length > 6) records.shift();
    },
    result(block) {
      if (block.type !== 'tool_result' || !block.tool_use_id) return;
      const index = records.findIndex((r) => r.id === block.tool_use_id);
      if (index < 0) return;
      if (block.is_error) { records.splice(index, 1); return; }
      const entry = records[index];
      entry.finished = true;
      if (!entry.echoPid) return;
      const output = Array.isArray(block.content) ? block.content.map((b) => b.text).join('\n') : String(block.content || '');
      entry.pid = output.trim().match(/^(?:pid[=: ]\s*)?([1-9]\d{0,7})$/i)?.[1];
    },
    recent() {
      return records.map((r) => [
        r.pid ? `后台 PID=${r.pid}` : (r.finished ? '执行过' : '尝试启动（未确认）'),
        r.port ? `指定端口=${r.port}` : '', r.summary,
      ].filter(Boolean).join(' '));
    },
  };
}
