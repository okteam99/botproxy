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
  cut: ok, basename: ok, dirname: ok, realpath: ok, readlink: ok, which: ok, diff: ok, cmp: ok, nl: ok, tr: ok,
  true: ok, cd: ok, whoami: ok, uname: ok, hostname: ok, id: ok, ps: ok, column: ok, md5sum: ok, sha256sum: ok,
  grep: ok, egrep: ok, fgrep: ok,
  // jq 不会写文件；$ENV / env 会把环境变量（可能含密钥）打出来
  jq: (a) => (a.some((x) => /\$ENV\b|(^|[^\w$.])env\b/.test(x)) ? 'jq 读取环境变量（可能含密钥）' : ''),
  rg: no('--pre', '--hostname-bin'),
  find: no('-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'),
  sort: (a) => (a.some((x) => x === '-o' || x.startsWith('--output') || /^-[a-zA-Z]*o/.test(x)) ? 'sort -o 会写文件'
    : a.some((x) => x.startsWith('--compress-program')) ? 'sort --compress-program 会执行别的程序' : ''),
  uniq: (a) => {
    const files = [];
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      if (/^-[fsw]$/.test(x) || /^--(skip-fields|skip-chars|check-chars)$/.test(x)) { i++; continue; } // 带值的参数
      if (x.startsWith('-') && x !== '-') continue;
      files.push(x);
    }
    return files.length > 1 ? 'uniq 带输出文件会写文件' : '';
  },
  tree: no('-o'),
  date: (a) => (a.some((x) => x === '-s' || x.startsWith('--set')) ? 'date -s 会改系统时间' : ''),
  sed: (a) => sedViolation(sedInfo(a)),
  awk: (a) => awkViolation(awkInfo(a)), gawk: (a) => awkViolation(awkInfo(a)), mawk: (a) => awkViolation(awkInfo(a)), nawk: (a) => awkViolation(awkInfo(a)),
  git: gitCheck,
};
/** 只读命令表（命令名 → 参数检查，返回 '' 即只读）。确认处理层（approval.mjs）复用它。 */
export const READONLY_COMMANDS = COMMANDS;

const GIT_READ = new Set(['status', 'log', 'diff', 'show', 'blame', 'ls-files', 'ls-tree', 'rev-parse', 'rev-list', 'describe', 'grep',
  'cat-file', 'merge-base', 'shortlog', 'name-rev', 'whatchanged', 'reflog', 'count-objects', 'for-each-ref', 'show-ref', 'diff-tree',
  'diff-index', 'diff-files', 'check-ignore', 'check-attr', 'show-branch', 'range-diff', 'cherry', 'annotate']);
// git branch / tag：带了这些参数就是在列出（其余不带「-」的参数是匹配模式）；带了写参数的不算只读
const BRANCH_LISTING = /^(-l|--list|--(contains|no-contains|merged|no-merged|points-at)(=.*)?)$/;
const BRANCH_WRITE = /^(-[a-zA-Z]*[dDmMcCfut]|--(delete|move|copy|force|set-upstream-to|set-upstream|unset-upstream|edit-description|track|no-track|create-reflog|recurse-submodules)(=|$))/;
const TAG_LISTING = /^(-l|--list|-n\d*|--(contains|no-contains|merged|no-merged|points-at)(=.*)?)$/;
const TAG_WRITE = /^(-[a-zA-Z]*[asufdmFe]|--(annotate|sign|local-user|force|delete|message|file|edit|create-reflog|cleanup)(=|$))/;
/** git branch / tag 是否只是列出：没有写参数；有不带「-」的参数时必须带了列出类的参数（否则是新建）。 */
function listsOnly(a, listing, write) {
  if (a.some((x) => write.test(x))) return false;
  const names = a.filter((x) => !x.startsWith('-'));
  return !names.length || a.some((x) => listing.test(x));
}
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
  if (sub === 'branch') return listsOnly(a, BRANCH_LISTING, BRANCH_WRITE) ? '' : 'git branch 只允许列出分支';
  if (sub === 'tag') return listsOnly(a, TAG_LISTING, TAG_WRITE) ? '' : 'git tag 只允许列出标签';
  if (sub === 'remote') return flagsOnly(['-v', 'show']) || (a[0] === 'get-url' && a.length === 2) ? '' : 'git remote 只允许查看';
  if (sub === 'stash') return a[0] === 'list' || (a[0] === 'show' && a.length <= 3) ? '' : 'git stash 只允许 list / show';
  if (sub === 'worktree') return a[0] === 'list' ? '' : 'git worktree 只允许 list';
  if (sub === 'config') return ['--get', '--list', '-l', '--get-all'].includes(a[0]) && a.length <= 2 ? '' : 'git config 只允许读取';
  return `git ${sub} 不是只读的查看命令`;
}

// ---------- sed ----------
const SED_LONG = new Set(['--quiet', '--silent', '--regexp-extended', '--unbuffered', '--null-data', '--zero-terminated', '--separate', '--posix', '--debug', '--sandbox', '--follow-symlinks', '--binary', '--help', '--version']);
const SED_SIMPLE = new Set('=dDgGhHnNpPxzF');

/**
 * 解析 sed 的参数和脚本，找出会写文件、执行命令、读别的文件的写法。
 * 返回 { inplace, scriptFile, files, writes, reads, exec, odd }：writes = w / W 命令和 s///w 写的文件，reads = r / R 读的文件，
 * exec = e 命令或 s///e，odd = 认不出的写法（调用方按不安全处理）。判定从严：解析和 sed 不一致时只会多报，不会漏报。
 */
export function sedInfo(args) {
  const info = { inplace: false, scriptFile: false, files: [], writes: [], reads: [], exec: false, odd: '' };
  const scripts = [];
  let explicit = false;
  for (let i = 0; i < args.length; i++) {
    const x = String(args[i]);
    if (x === '--') { info.files.push(...args.slice(i + 1).map(String)); break; }
    if (x.startsWith('--')) {
      const eq = x.indexOf('=');
      const name = eq < 0 ? x : x.slice(0, eq);
      const val = eq < 0 ? undefined : x.slice(eq + 1);
      if (name === '--expression') { explicit = true; scripts.push(val ?? String(args[++i] ?? '')); } else if (name === '--file') { info.scriptFile = true; if (val === undefined) i++; } else if (name === '--in-place') info.inplace = true;
      else if (name === '--line-length') { if (val === undefined) i++; } else if (!SED_LONG.has(name) || val !== undefined) info.odd ||= `参数 ${x}`;
      continue;
    }
    if (x.length > 1 && x.startsWith('-')) {
      for (let k = 1; k < x.length; k++) {
        const ch = x[k];
        if (ch === 'e' || ch === 'f' || ch === 'l') { // 带值：值可以紧跟着写，也可以是下一个参数
          const val = k + 1 < x.length ? x.slice(k + 1) : String(args[++i] ?? '');
          if (ch === 'e') { explicit = true; scripts.push(val); } else if (ch === 'f') info.scriptFile = true;
          break;
        }
        if (ch === 'i') { info.inplace = true; break; } // -i[后缀]
        if (!'nrEsuzb'.includes(ch)) { info.odd ||= `参数 ${x}`; break; }
      }
      continue;
    }
    info.files.push(x);
  }
  if (!explicit && !info.scriptFile) {
    if (!info.files.length) { info.odd ||= '缺少脚本'; return info; }
    scripts.push(info.files.shift());
  }
  if (scripts.length) sedScan(scripts.join('\n'), info); // 多个 -e 按换行接起来，和 sed 一样
  return info;
}

function sedScan(s, info) {
  const n = s.length;
  let i = 0;
  const odd = (why) => { info.odd ||= why; };
  const ws = () => { while (i < n && (s[i] === ' ' || s[i] === '\t')) i++; };
  const toEol = () => { let j = s.indexOf('\n', i); if (j < 0) j = n; const t = s.slice(i, j); i = j; return t; };
  const digits = () => { const st = i; while (i < n && s[i] >= '0' && s[i] <= '9') i++; return i > st; };
  // 读到没转义的分隔符 d（含）为止。regex = true 时认方括号表达式（GNU sed 里方括号中的分隔符不算结束）
  const until = (d, regex) => {
    for (; i < n; i++) {
      const ch = s[i];
      if (ch === '\\') { i++; continue; }
      if (ch === '\n') return false;
      if (regex && ch === '[') {
        let j = i + 1;
        if (s[j] === '^') j++;
        if (s[j] === ']') j++;
        for (; j < n && s[j] !== ']'; j++) {
          if (s[j] === '\\' || s[j] === '\n') return false; // 方括号里的反斜杠各家处理不一，不猜
          if (s[j] === '[' && /[:=.]/.test(s[j + 1] || '')) { const e = s.indexOf(s[j + 1] + ']', j + 2); if (e < 0) return false; j = e + 1; }
        }
        if (j >= n) return false;
        i = j;
        continue;
      }
      if (ch === d) { i++; return true; }
    }
    return false;
  };
  const addr = () => { // 1 = 读到一个地址，0 = 没有地址，-1 = 认不出
    const ch = s[i];
    if (ch === '/' || ch === '\\') {
      let d = '/';
      if (ch === '\\') { d = s[i + 1]; if (!d || d === '\n' || d === '\\') return -1; i++; }
      i++;
      if (!until(d, true)) return -1;
      while (s[i] === 'I' || s[i] === 'M') i++;
      return 1;
    }
    if (digits()) { if (s[i] === '~') { i++; if (!digits()) return -1; } return 1; }
    if (ch === '$') { i++; return 1; }
    return 0;
  };
  while (i < n) {
    while (i < n && /[\s;}]/.test(s[i])) i++;
    if (i >= n) break;
    if (s[i] === '#') { toEol(); continue; }
    const a1 = addr();
    if (a1 < 0) return odd('地址写法认不出');
    if (a1) {
      ws();
      if (s[i] === ',') {
        i++; ws();
        if (s[i] === '+' || s[i] === '~') { i++; if (!digits()) return odd('地址写法认不出'); } else if (addr() <= 0) return odd('地址写法认不出');
      }
    }
    ws();
    while (s[i] === '!') { i++; ws(); }
    const c = s[i++];
    if (c === undefined) return odd('地址后面缺少命令');
    if (c === '{') continue;
    if (SED_SIMPLE.has(c) || c === '}') { /* 不带参数 */ } else if ('lLqQ'.includes(c)) { ws(); digits(); } else if (':btT'.includes(c)) {
      ws();
      const m = /^[^;\n]*/.exec(s.slice(i))[0];
      if ((c === ':' && !m.trim()) || (m.trim() && !/^[\w.-]+$/.test(m.trim()))) return odd('标签写法认不出');
      i += m.length;
    } else if ('aic'.includes(c)) { // 追加 / 插入 / 替换的文本到行尾，反斜杠续行
      for (; i < n && s[i] !== '\n'; i++) if (s[i] === '\\') i++;
    } else if ('rRwW'.includes(c)) {
      ws();
      (c === 'r' || c === 'R' ? info.reads : info.writes).push(toEol());
    } else if (c === 'e') {
      info.exec = true; toEol();
    } else if (c === 's' || c === 'y') {
      const d = s[i];
      if (!d || d === '\n' || d === '\\') return odd(`${c} 命令的分隔符认不出`);
      i++;
      if (!until(d, c === 's') || !until(d, false)) return odd(`${c} 命令没有结束`);
      if (c === 's') {
        for (;;) {
          const f = s[i];
          if (f !== undefined && /[gpiImM0-9]/.test(f)) { i++; continue; }
          if (f === 'e') { info.exec = true; i++; continue; }
          if (f === 'w') { i++; ws(); info.writes.push(toEol()); }
          break;
        }
      }
    } else if (c === 'v') { // 只认一个版本号；后面紧跟别的命令（GNU sed 会照样执行）由下面的检查按认不出处理
      ws();
      while (i < n && /[0-9.]/.test(s[i])) i++;
    } else return odd(`命令 ${c} 认不出`);
    ws();
    if (i < n && !/[;\n}#]/.test(s[i])) return odd('命令后面的写法认不出');
  }
}

/** sed 不是只读时返回原因。 */
export function sedViolation(info) {
  if (info.inplace) return 'sed -i 会改文件';
  if (info.scriptFile) return 'sed -f 用脚本文件，无法确认只读';
  if (info.exec) return 'sed 脚本会执行命令（e）';
  if (info.writes.length) return 'sed 脚本会写文件（w）';
  if (info.reads.length) return 'sed 脚本会读别的文件（r）';
  if (info.odd) return `sed 的写法无法确认只读（${info.odd}）`;
  return '';
}

// ---------- awk ----------
const AWK_SAFE_FLAGS = new Set(['-b', '--characters-as-bytes', '-c', '--traditional', '-N', '--use-lc-numeric', '-P', '--posix', '-r', '--re-interval',
  '-s', '--no-optimize', '-S', '--sandbox', '-t', '--lint-old', '-V', '--version', '-h', '--help', '-O', '--optimize']);
// 这些词后面的「/」是正则的开头，不是除号
const AWK_BEFORE_REGEX = new Set(['print', 'printf', 'return', 'in', 'case', 'do', 'else']);

/**
 * 解析 awk 的参数和程序。返回 { exec, write, env, read, odd }（各是原因，'' = 没有）：
 * exec = system() 或管道（cmd | getline、print | cmd）；write = print / printf 重定向到文件（/dev/stdout、/dev/stderr 除外）；
 * env = 读 ENVIRON / PROCINFO；read = getline < 文件；odd = 认不出的写法或参数（-f 程序文件、-o / -p 写文件、-l 加载扩展等）。
 */
export function awkInfo(args) {
  const info = { exec: '', write: '', env: '', read: '', odd: '' };
  let prog = null;
  let i = 0;
  for (; i < args.length; i++) {
    const x = String(args[i]);
    if (x === '--') { i++; break; }
    if (!x.startsWith('-') || x === '-') break;
    if (x === '-F' || x === '-v' || x === '--field-separator' || x === '--assign') { i++; continue; }
    if (/^-[Fv]./.test(x) || /^--(field-separator|assign)=/.test(x)) continue;
    if (x === '-e' || x === '--source') { prog = (prog === null ? '' : prog + '\n') + String(args[++i] ?? ''); continue; }
    if (x.startsWith('--source=')) { prog = (prog === null ? '' : prog + '\n') + x.slice(9); continue; }
    if (AWK_SAFE_FLAGS.has(x)) continue;
    info.odd = x === '-f' || x.startsWith('--file') || /^-f./.test(x) ? 'awk -f 用程序文件' : `参数 ${x}`;
    return info;
  }
  if (prog === null) {
    if (i >= args.length) { info.odd = '缺少程序'; return info; }
    prog = String(args[i]);
  }
  awkScan(prog, info);
  return info;
}

function awkScan(src, info) {
  // 兜底：不管词法分析认成什么，程序里出现这些就按危险处理（防止字符串 / 正则认错位置把它们藏起来）
  if (/\bsystem\s*\(/.test(src)) info.exec ||= 'awk 脚本调用 system() 执行命令';
  if (/\|\s*(getline\b|")|\|&/.test(src)) info.exec ||= 'awk 脚本里有管道（cmd | getline 或 print | cmd）';
  if (/\b(ENVIRON|PROCINFO)\b/.test(src)) info.env ||= 'awk 脚本读取 ENVIRON / PROCINFO（可能含密钥）';
  if (/\b(ARGV|ARGC)\b/.test(src)) info.read ||= 'awk 脚本改写要读的文件（ARGV / ARGC）';
  const n = src.length;
  let i = 0;
  let value = false; // 上一个记号是值（标识符、数字、字符串、右括号）：此时「/」是除号
  let amb = false; // 上一个记号之后的「/」是除号还是正则各家 awk 认法不一（++、--、getline、length 之后）：遇到就不猜
  let cont = false; // 上一个记号是 , && ||：后面的换行不结束语句
  let inPrint = false; // 在 print / printf 语句里：语句顶层的 > 和 >> 是输出重定向
  let depth = 0;
  let getline = false;
  const odd = (why) => { info.odd ||= why; };
  while (i < n) {
    const c = src[i];
    if (c === '\\' && src[i + 1] === '\n') { i += 2; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '\n' && cont) { i++; continue; }
    if (c === '#') { while (i < n && src[i] !== '\n') i++; continue; } // 注释不改变「换行是否续行」
    const wasAmb = amb;
    amb = false;
    cont = c === ',' || ((c === '&' || c === '|') && src[i + 1] === c);
    if (c === '\n' || c === ';' || c === '{' || c === '}') { inPrint = false; getline = false; depth = 0; value = false; i++; continue; }
    if (c === '/' && wasAmb) return odd('「/」是除号还是正则说不准');
    if (c === '&' && src[i + 1] === '&') { i += 2; value = false; continue; }
    if (c === '"') {
      for (i++; i < n && src[i] !== '"'; i++) { if (src[i] === '\\') i++; if (src[i] === '\n') return odd('字符串没有闭合'); }
      if (i >= n) return odd('字符串没有闭合');
      i++; value = true; continue;
    }
    if (c === '/' && !value) { // 正则
      for (i++; i < n && src[i] !== '/'; i++) {
        if (src[i] === '\\') { i++; continue; }
        if (src[i] === '\n') return odd('正则没有闭合');
        if (src[i] === '[') {
          let j = i + 1;
          if (src[j] === '^') j++;
          if (src[j] === ']') j++;
          for (; j < n && src[j] !== ']'; j++) {
            if (src[j] === '\\' || src[j] === '\n') return odd('正则的方括号写法认不出');
            if (src[j] === '[' && /[:=.]/.test(src[j + 1] || '')) { const e = src.indexOf(src[j + 1] + ']', j + 2); if (e < 0) return odd('正则的方括号写法认不出'); j = e + 1; }
          }
          if (j >= n) return odd('正则没有闭合');
          i = j;
        }
      }
      if (i >= n) return odd('正则没有闭合');
      i++; value = true; continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const w = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))[0];
      i += w.length;
      if (w === 'system') info.exec ||= 'awk 脚本调用 system() 执行命令';
      if (w === 'ENVIRON' || w === 'PROCINFO') info.env ||= `awk 脚本读取 ${w}（可能含密钥）`;
      if (w === 'print' || w === 'printf') { inPrint = true; depth = 0; }
      if (w === 'getline') getline = true;
      value = !AWK_BEFORE_REGEX.has(w);
      amb = w === 'getline' || w === 'length';
      continue;
    }
    if (/[0-9.]/.test(c)) { i += /^[0-9.]*([eE][+-]?[0-9]+)?/.exec(src.slice(i))[0].length || 1; value = true; continue; }
    if (c === '|') {
      if (src[i + 1] === '|') { i += 2; value = false; continue; }
      info.exec ||= 'awk 脚本里有管道（cmd | getline 或 print | cmd）';
      i++; value = false; continue;
    }
    if (c === '>') {
      const op = src[i + 1] === '>' || src[i + 1] === '=' ? c + src[i + 1] : c;
      i += op.length;
      if (inPrint && depth <= 0) {
        while (src[i] === ' ' || src[i] === '\t') i++;
        const m = /^"([^"\\\n]*)"/.exec(src.slice(i));
        if (!(m && /^\/dev\/(stdout|stderr|null)$/.test(m[1]))) info.write ||= 'awk 脚本把输出重定向到文件';
      }
      value = false; continue;
    }
    if (c === '<') { if (getline && src[i + 1] !== '=') info.read ||= 'awk 脚本用 getline 读别的文件'; i++; value = false; continue; }
    if (c === '@') return odd('gawk 的 @ 指令');
    if (c === '(' || c === '[') { if (c === '(') depth++; i++; value = false; continue; }
    if (c === ')' || c === ']') { if (c === ')') depth--; i++; value = true; continue; }
    if ((c === '+' || c === '-') && src[i + 1] === c) { i += 2; amb = true; continue; } // ++ / --
    if (c === '$') { i++; value = false; continue; }
    i++; value = false;
  }
}

/** awk 不是只读时返回原因。 */
export function awkViolation(info) {
  return info.exec || info.write || info.env || info.read || (info.odd ? `awk 的写法无法确认只读（${info.odd}）` : '');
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
