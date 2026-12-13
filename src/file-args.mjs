// 命令的参数里哪些是要读的文件、哪个是模式 / 过滤表达式。密钥检查（approval.mjs）据此：
//   - 认出当文件读的裸文件名（cat credentials、head secrets）——别处单独的 credentials、token 多半是搜索词，不算；
//   - 不把 jq 的过滤表达式（jq .env）当成文件。

// 参数都是文件的读取 / 复制类命令（选项的取值不会恰好叫 credentials、secrets，一并当文件查也无妨）
const ALL_FILES = new Set(['cat', 'tac', 'head', 'tail', 'less', 'more', 'most', 'bat', 'batcat', 'nl', 'xxd', 'od', 'hexdump', 'hd',
  'strings', 'base64', 'base32', 'basenc', 'sort', 'uniq', 'cut', 'paste', 'fold', 'fmt', 'rev', 'column', 'iconv', 'diff', 'sdiff',
  'diff3', 'cmp', 'comm', 'join', 'expand', 'unexpand', 'pr', 'split', 'csplit', 'cp', 'mv', 'scp', 'rsync', 'tar', 'bsdtar', 'zip',
  '7z', 'gzip', 'gunzip', 'bzip2', 'xz', 'zstd', 'lz4', 'zcat', 'zless', 'source', '.', 'vi', 'vim', 'nvim', 'view', 'nano', 'emacs',
  'ed', 'gpg', 'sops']);

// 第一个参数是模式 / 脚本 / 过滤表达式、后面才是文件的命令。
//   short / long：带单独取值的选项；two：带两个取值的长选项；pat / plong：用选项给出了模式（grep -e、sed -f），这时没有模式参数；
//   fshort / flong：取值是文件的选项（grep -f 模式文件、jq --rawfile 名字 文件 的第二个取值）
const GREP = { short: 'efmABCdDX', long: ['regexp', 'file', 'max-count', 'after-context', 'before-context', 'context', 'label', 'binary-files', 'devices', 'directories', 'exclude', 'include', 'exclude-dir', 'exclude-from', 'group-separator'], pat: 'ef', plong: ['regexp', 'file'], fshort: 'f', flong: ['file', 'exclude-from'] };
const RG = { short: 'efgtTmABCjMEr', long: ['regexp', 'file', 'glob', 'iglob', 'type', 'type-not', 'type-add', 'type-clear', 'max-count', 'after-context', 'before-context', 'context', 'threads', 'max-columns', 'max-depth', 'max-filesize', 'encoding', 'engine', 'sort', 'sortr', 'replace', 'pre', 'pre-glob', 'colors', 'path-separator', 'context-separator', 'field-match-separator', 'field-context-separator', 'ignore-file', 'dfa-size-limit', 'regex-size-limit'], pat: 'ef', plong: ['regexp', 'file'], fshort: 'f', flong: ['file', 'ignore-file'] };
const SED = { short: 'efl', long: ['expression', 'file', 'line-length'], pat: 'ef', plong: ['expression', 'file'], fshort: 'f', flong: ['file'] };
const AWK = { short: 'fvF', long: ['file', 'assign', 'field-separator'], pat: 'f', plong: ['file'], fshort: 'f', flong: ['file'] };
const JQ = { short: 'fL', long: ['from-file', 'indent', 'arg', 'argjson', 'slurpfile', 'rawfile'], two: ['arg', 'argjson', 'slurpfile', 'rawfile'], pat: 'f', plong: ['from-file'], fshort: 'f', flong: ['from-file', 'slurpfile', 'rawfile'] };
const PATTERN_FIRST = { grep: GREP, egrep: GREP, fgrep: GREP, rg: RG, sed: SED, gsed: SED, awk: AWK, gawk: AWK, mawk: AWK, nawk: AWK, jq: JQ, gojq: JQ, jaq: JQ };

// 后面跟着真正命令的包装命令（xargs cat、env A=1 cat、timeout 5 cat）：跳过它和它的开关、赋值、时长
const WRAPPERS = new Set(['command', 'builtin', 'exec', 'nohup', 'time', 'env', 'nice', 'xargs', 'sudo', 'doas', 'timeout', 'stdbuf', 'ionice', 'chrt', 'taskset']);
const WRAPPER_ARG = /^(-.*|[A-Za-z_]\w*=.*|\d+(\.\d+)?[smhd]?)$/;

/**
 * words[k0] 是命令名。返回 { files：当文件读的参数位置, pattern：模式 / 过滤表达式的位置（没有为 -1）,
 * jqPath：jq 的字段路径过滤表达式（jq .env 里的 .env）的位置（没有为 -1） }。认不得的命令 files 为空。
 */
export function fileArgs(words, k0 = 0) {
  let name = String(words[k0] || '').split('/').pop();
  for (let n = 0; WRAPPERS.has(name) && n < 4; n++) {
    k0++;
    while (k0 < words.length && WRAPPER_ARG.test(words[k0])) k0++;
    name = String(words[k0] || '').split('/').pop();
  }
  const files = new Set();
  const out = { files, pattern: -1, jqPath: -1 };
  if (ALL_FILES.has(name)) {
    let end = false;
    for (let k = k0 + 1; k < words.length; k++) {
      if (!end && words[k] === '--') end = true;
      else if (end || !words[k].startsWith('-') || words[k] === '-') files.add(k);
    }
    return out;
  }
  const spec = PATTERN_FIRST[name];
  if (!spec) return out;
  const pos = [];
  let patGiven = false;
  let end = false;
  for (let k = k0 + 1; k < words.length; k++) {
    const w = words[k];
    if (end || !w.startsWith('-') || w === '-') { pos.push(k); continue; }
    if (w === '--') { end = true; continue; }
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const opt = w.slice(2, eq < 0 ? undefined : eq);
      if (spec.plong.includes(opt)) patGiven = true;
      if (!spec.long.includes(opt)) continue;
      const n = eq >= 0 ? 0 : spec.two?.includes(opt) ? 2 : 1; // 带等号时取值已经在这个词里
      if (spec.flong.includes(opt)) files.add(eq >= 0 ? k : k + n);
      k += n;
      continue;
    }
    for (let j = 1; j < w.length; j++) { // -rnA3、-ie 模式：第一个带取值的字母之后是取值（或者取值是下一个词）
      const ch = w[j];
      if (spec.pat.includes(ch)) patGiven = true;
      if (!spec.short.includes(ch)) continue;
      if (j === w.length - 1) { if (spec.fshort.includes(ch)) files.add(k + 1); k++; }
      break;
    }
  }
  // grep、sed、jq 的选项可以写在参数后面（grep foo -e bar 里 foo 是文件），所以先看完全部选项再分模式和文件
  if (!patGiven && pos.length) out.pattern = pos.shift();
  for (const k of pos) files.add(k);
  for (const k of files) if (k >= words.length) files.delete(k);
  if (spec === JQ && out.pattern >= 0 && JQ_PATH_RE.test(words[out.pattern])) out.jqPath = out.pattern;
  return out;
}

// jq 后面只跟这些不带取值的开关时，下一个词是过滤表达式
const JQ_FLAG = /^(-[cCrjaenSMRs]+|--(raw-output|raw-output0|compact-output|slurp|null-input|exit-status|sort-keys|monochrome-output|color-output|raw-input|join-output|ascii-output|tab|seq|stream))$/;
// 只认字段路径（.env、.config.env、.env.API_KEY）：这种过滤表达式读不了文件（import / include 会读 .json、.jq 文件，不认）
const JQ_PATH = '\\.[A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*';
const JQ_PATH_RE = new RegExp(`^${JQ_PATH}$`);
// 命令开头（开头或 ; & | 之后）的 jq，后面只有不带取值的开关，再跟一个字段路径（可以加引号）
const RAW_JQ = new RegExp(`(?<=^|[;&|])([ \\t]*jq)((?:[ \\t]+-[\\w-]+)*)[ \\t]+(['"]?)(${JQ_PATH})\\3(?=[ \\t;&|]|$)`, 'g');

// 和 jq 连用的普通程序：都不是能改 shell 里 jq 指向的内建命令（alias、hash、declare、export、read、printf -v、source、eval…）
const JQ_PEERS = new Set(['jq', 'cat', 'echo', 'curl', 'wget', 'gh', 'kubectl', 'docker', 'git', 'cd', 'ls', 'head', 'tail', 'grep', 'egrep',
  'rg', 'sort', 'uniq', 'wc', 'cut', 'tr', 'sed', 'awk', 'find', 'xargs', 'base64', 'yq', 'true', 'npm']);
/**
 * 只有简单的命令才把 jq 的字段路径当过滤表达式：单行、没有 here-doc / 括号 / 命令替换 / ${…}（${BASH_CMDS[jq]:=…} 能改 jq 的指向），
 * 能解析，每一段的命令名都在上面的清单里（没有赋值、函数、别名、{ } 命令组这类写法）。其余照旧当文件查，只会多问不会漏。
 * segs：parseShell 的结果。
 */
export function jqSimple(raw, { segs, error } = {}) {
  if (error || !segs?.length || /[\n\r`()]|\$\(|\$\{|<</.test(raw)) return false;
  return segs.every((s) => s.words.length > 0 && JQ_PEERS.has(s.words[0]) && (s.redirects || []).every((r) => r.op !== '<' && r.target === '/dev/null'));
}

/**
 * 原文扫描前把 jq 的字段路径过滤表达式换成占位词（jq .env 里的 .env 不是文件）。只对 jqSimple 的命令调用。
 * inQuotes(s, at)：位置 at 是否在引号里——引号里的 jq 不是命令。
 */
export function stripJqFilters(raw, inQuotes) {
  return raw.replace(RAW_JQ, (m, cmd, flags, q, f, at, s) => {
    if (inQuotes(s, at)) return m;
    if (!flags.trim().split(/\s+/).filter(Boolean).every((x) => JQ_FLAG.test(x))) return m;
    return `${cmd}${flags} JQ_FILTER`;
  });
}
