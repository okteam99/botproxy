// 后台查询小兵（lookup）的只读判定：它中途的确认请求不交给 router，由这里直接答复。
// 只读的放行；其余一律拒绝并说明原因。判定从严：拿不准的按「不是只读」处理。

/** 小兵能用的内置工具；Bash 不预先放行，每条命令都经过下面的判定。 */
export const LOOKUP_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Bash'];
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'LS', 'TodoWrite']);

// 只看不写的命令。值是额外检查：返回字符串 = 不允许的原因。
const flagIn = (args, ...bad) => args.find((a) => bad.some((b) => a === b || a.startsWith(b + '=')));
const no = (...bad) => (args) => { const f = flagIn(args, ...bad); return f ? `参数 ${f} 会写文件或执行命令` : ''; };
const ok = () => '';
const COMMANDS = {
  ls: ok, cat: ok, head: ok, tail: ok, wc: ok, pwd: ok, echo: ok, printf: ok, stat: ok, file: ok, du: ok, df: ok,
  cut: ok, basename: ok, dirname: ok, realpath: ok, readlink: ok, which: ok, diff: ok, cmp: ok, jq: ok, nl: ok, tr: ok,
  true: ok, cd: ok, whoami: ok, uname: ok, hostname: ok, id: ok, ps: ok, column: ok, md5sum: ok, sha256sum: ok,
  grep: ok, egrep: ok, fgrep: ok,
  rg: no('--pre', '--hostname-bin'),
  find: no('-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'),
  sort: (a) => (a.some((x) => x === '-o' || x.startsWith('--output') || /^-[a-zA-Z]*o/.test(x)) ? 'sort -o 会写文件' : ''),
  uniq: (a) => (a.filter((x) => !x.startsWith('-')).length > 1 ? 'uniq 带输出文件会写文件' : ''),
  tree: no('-o'),
  date: (a) => (a.some((x) => x === '-s' || x.startsWith('--set')) ? 'date -s 会改系统时间' : ''),
  // sed 只允许「-n '10,20p' 文件」这种按行号打印的写法
  sed: (a) => (a[0] === '-n' && /^[0-9,$ ]+p$/.test(a[1] || '') && !a.slice(2).some((x) => x.startsWith('-')) ? '' : "sed 只允许 -n '起,止p' 这种打印行的写法"),
  git: gitCheck,
};
/** 只读命令表（命令名 → 参数检查，返回 '' 即只读）。确认处理层（approval.mjs）复用它。 */
export const READONLY_COMMANDS = COMMANDS;

const GIT_READ = new Set(['status', 'log', 'diff', 'show', 'blame', 'ls-files', 'ls-tree', 'rev-parse', 'rev-list', 'describe', 'grep',
  'cat-file', 'merge-base', 'shortlog', 'name-rev', 'whatchanged', 'reflog', 'count-objects', 'for-each-ref', 'show-ref', 'diff-tree']);
function gitCheck(args) {
  const a = [...args];
  // 前置的全局参数：只认 -C <目录> 和 --no-pager
  while (a.length) {
    if (a[0] === '-C' && a.length > 1) a.splice(0, 2);
    else if (a[0] === '--no-pager') a.shift();
    else break;
  }
  const sub = a.shift();
  if (!sub) return 'git 缺少子命令';
  const out = a.find((x) => x === '-o' || x.startsWith('--output'));
  if (out) return `git 参数 ${out} 会写文件`;
  if (GIT_READ.has(sub)) {
    if (sub === 'reflog' && a[0] && !a[0].startsWith('-') && a[0] !== 'show') return `git reflog ${a[0]} 会改动仓库`;
    return '';
  }
  const flagsOnly = (allowed) => a.every((x) => allowed.includes(x));
  if (sub === 'branch') return flagsOnly(['-a', '-r', '-v', '-vv', '--all', '--remotes', '--list', '--show-current', '--no-color']) ? '' : 'git branch 只允许列出分支';
  if (sub === 'tag') return flagsOnly(['-l', '--list', '-n']) ? '' : 'git tag 只允许列出标签';
  if (sub === 'remote') return flagsOnly(['-v', 'show']) || (a[0] === 'get-url' && a.length === 2) ? '' : 'git remote 只允许查看';
  if (sub === 'stash') return a[0] === 'list' || (a[0] === 'show' && a.length <= 3) ? '' : 'git stash 只允许 list / show';
  if (sub === 'worktree') return a[0] === 'list' ? '' : 'git worktree 只允许 list';
  if (sub === 'config') return ['--get', '--list', '-l', '--get-all'].includes(a[0]) && a.length <= 2 ? '' : 'git config 只允许读取';
  return `git ${sub} 不是只读的查看命令`;
}

/**
 * 把一条 shell 命令切成若干段（按 | || && ; 换行），每段是一组词。
 * 认引号和反斜杠；出现重定向、命令替换、后台执行等无法确认只读的写法时返回 { error }。
 */
export function splitShell(command) {
  // 丢弃输出和合并 stderr 不算写文件
  const src = String(command || '').replace(/\s[12]?>\s*\/dev\/null/g, ' ').replace(/\s2>&1/g, ' ');
  const segs = [];
  let words = [];
  let cur = '';
  let has = false; // 当前词是否已开始（空引号也算一个词）
  const endWord = () => { if (has) words.push(cur); cur = ''; has = false; };
  const endSeg = () => { endWord(); if (words.length) segs.push(words); words = []; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      if (j < 0) return { error: '引号没有闭合' };
      cur += src.slice(i + 1, j); has = true; i = j;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < src.length && src[j] !== '"'; j++) {
        if (src[j] === '`' || (src[j] === '$' && src[j + 1] === '(')) return { error: '含命令替换' };
        if (src[j] === '\\' && j + 1 < src.length) j++;
        cur += src[j];
      }
      if (j >= src.length) return { error: '引号没有闭合' };
      has = true; i = j;
    } else if (c === '\\') {
      if (i + 1 < src.length) { cur += src[++i]; has = true; }
    } else if (c === '`' || (c === '$' && src[i + 1] === '(')) {
      return { error: '含命令替换' };
    } else if (c === '>' || c === '<') {
      return { error: '含重定向（可能写文件）' };
    } else if (c === '|' || c === ';' || c === '\n') {
      if (c === '|' && src[i + 1] === '|') i++;
      endSeg();
    } else if (c === '&') {
      if (src[i + 1] !== '&') return { error: '含后台执行' };
      i++; endSeg();
    } else if (c === '(' || c === ')' || c === '{' || c === '}') {
      if (has) cur += c; else return { error: '含子 shell 或命令组' };
    } else if (/\s/.test(c)) {
      endWord();
    } else { cur += c; has = true; }
  }
  endSeg();
  return { segs };
}

/** Bash 命令不是只读时返回原因，是只读时返回 ''。 */
export function bashViolation(command) {
  const { segs, error } = splitShell(command);
  if (error) return error;
  if (!segs.length) return '空命令';
  for (const [name, ...args] of segs) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(name)) return '含环境变量赋值';
    const check = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
    if (!check) return `命令 ${name} 不在只读命令的范围内`;
    const why = check(args);
    if (why) return why;
  }
  return '';
}

/** 一次工具调用不属于只读时返回原因（给小兵看），属于只读时返回 ''。 */
export function readOnlyViolation(tool, input) {
  if (READ_TOOLS.has(tool)) return '';
  if (tool === 'Bash') return bashViolation(input?.command);
  return `工具 ${tool} 不属于只读操作`;
}
