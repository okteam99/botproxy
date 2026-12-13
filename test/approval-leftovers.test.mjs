// fix-approval-noise-2 留下的四处遗留：
//   1. 查询小兵（lookup）也拦读密钥文件（Bash 经确认通道 + Read / Glob / Grep / Bash 的 PreToolUse hook）；
//   2. 当文件读的裸文件名（cat credentials、cat secrets、cat .netrc）也拦；
//   3. jq .env 里的 .env 是过滤表达式，放行；jq . .env 这类真正读 .env 的照旧拦；
//   4. state.data.notices 只留最近 MAX_NOTICES 条。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-leftovers-'));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');

const { classifyApproval } = await import('../src/approval.mjs');
const { lookupGuard, lookupHookSettings } = await import('../src/lookup-guard.mjs');
const { Workers } = await import('../src/workers.mjs');
const { State, MAX_NOTICES } = await import('../src/config.mjs');
const { fileArgs } = await import('../src/file-args.mjs');

const BOT = '/root/.config/botproxy';
const MAIN = '/workspace/botproxy';
const WT = '/workspace/.botproxy-worktrees/botproxy/some-task';
const READ = { cwd: MAIN, mode: 'read', home: BOT, tmpDirs: ['/tmp'] };
const WRITE = { cwd: WT, worktree: WT, repo: MAIN, mode: 'write', home: BOT, tmpDirs: ['/tmp'] };
const bash = (command, c) => classifyApproval('Bash', { command }, c);
const show = (cmd, r) => `${cmd.replace(/\n/g, '⏎')}  →  ${r.verdict}（${r.reason}）`;
const blocked = (cmds) => {
  for (const c of [READ, WRITE]) for (const cmd of cmds) { const r = bash(cmd, c); assert.equal(r.verdict, 'escalate', show(cmd, r)); }
};
const notBlocked = (cmds) => {
  for (const c of [READ, WRITE]) for (const cmd of cmds) { const r = bash(cmd, c); assert.notEqual(r.verdict, 'escalate', show(cmd, r)); }
};

// ---------- 1. 查询小兵 ----------
const LQ = { id: 'Q1', cwd: MAIN };
const ask = (tool, input, lookup = LQ) => Workers.prototype.lookupApproval.call({}, lookup, tool, input);

test('查询小兵：Bash 读密钥文件被拒绝，原因交给小兵；普通的查看命令照旧放行', () => {
  for (const command of ['cat .env', 'cat ~/.ssh/id_ed25519', 'cat /root/.config/botproxy/config.json', 'cat credentials', 'jq . .env',
    'grep -r foo ~', 'head -5 secrets', 'cd /tmp && cat .netrc']) {
    const r = ask('Bash', { command });
    assert.equal(r.allow, false, command);
    assert.match(r.message, /密钥|凭据/, command);
  }
  for (const command of ['cat README.md', 'rg token src', 'jq .env package.json', 'git log --oneline -5', 'ls -la', 'grep -rn secrets docs']) {
    assert.deepEqual(ask('Bash', { command }), { allow: true }, command);
  }
  // 原来的只读判定照旧：写操作的拒绝原因不变
  assert.match(ask('Bash', { command: 'rm a.txt' }).message, /不在只读命令的范围内/);
});

test('查询小兵：Read / Grep / Glob 读到密钥文件或密钥目录时被拦（查询记录里没有 cwd 也能判）', () => {
  for (const [tool, input] of [['Read', { file_path: `${MAIN}/.env` }], ['Read', { file_path: '/root/.ssh/id_rsa' }],
    ['Read', { file_path: `${BOT}/config.json` }], ['Read', { file_path: `${MAIN}/config/credentials.json` }],
    ['Grep', { pattern: 'x', path: os.homedir() }], ['Grep', { pattern: '.', glob: '**/.env' }], ['Glob', { pattern: '*', path: '/root/.aws' }]]) {
    assert.match(lookupGuard(tool, input, { cwd: MAIN, home: BOT }), /密钥|凭据/, `${tool} ${JSON.stringify(input)}`);
    assert.equal(ask(tool, input, { id: 'Q2' }).allow, false, `${tool} ${JSON.stringify(input)}`);
  }
  for (const [tool, input] of [['Read', { file_path: `${MAIN}/src/approval.mjs` }], ['Read', { file_path: `${MAIN}/test/tokens.test.mjs` }],
    ['Read', { file_path: `${MAIN}/.env.example` }], ['Grep', { pattern: 'token', path: `${MAIN}/src` }], ['Glob', { pattern: '**/*.mjs' }]]) {
    assert.equal(lookupGuard(tool, input, { cwd: MAIN, home: BOT }), '', `${tool} ${JSON.stringify(input)}`);
    assert.deepEqual(ask(tool, input), { allow: true }, `${tool} ${JSON.stringify(input)}`);
  }
});

test('查询小兵的 PreToolUse hook：读密钥文件时退出码 2 并说明原因，其余退出码 0；坏输入按拦下处理', () => {
  const s = JSON.parse(lookupHookSettings(BOT));
  const [h] = s.hooks.PreToolUse;
  assert.match(h.matcher, /^(?=.*Read)(?=.*Grep)(?=.*Glob)(?=.*Bash)/);
  const run = (input) => spawnSync('sh', ['-c', h.hooks[0].command], { input, encoding: 'utf8' });
  const ev = (tool_name, tool_input) => JSON.stringify({ hook_event_name: 'PreToolUse', cwd: MAIN, tool_name, tool_input });
  let r = run(ev('Read', { file_path: `${MAIN}/.env` }));
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /只读查询.*\.env/);
  r = run(ev('Bash', { command: 'cat credentials' }));
  assert.equal(r.status, 2, r.stderr);
  r = run(ev('Read', { file_path: `${BOT}/config.json` }));
  assert.equal(r.status, 2, r.stderr);
  for (const input of [ev('Read', { file_path: `${MAIN}/README.md` }), ev('Bash', { command: 'jq .env package.json' }), ev('Grep', { pattern: 'token', path: 'src' })]) {
    r = run(input);
    assert.equal(r.status, 0, `${input} ${r.stderr}`);
  }
  r = run('not json');
  assert.equal(r.status, 2);
  // claude 自己判成只读、不来问的 Bash 也过完整的只读判定
  r = run(ev('Bash', { command: 'rm a.txt' }));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /不在只读命令的范围内/);
  // hook 进程起不来 / 报错退出也拦下
  const broken = h.hooks[0].command.replace(/^'[^']*'/, "'/nonexistent/node'");
  assert.equal(spawnSync('sh', ['-c', broken], { input: ev('Read', { file_path: `${MAIN}/README.md` }), encoding: 'utf8' }).status, 2);
});

// ---------- 2. 裸文件名 ----------
test('当文件读的裸文件名（不带扩展名、不带路径）也拦', () => {
  blocked([
    'cat credentials', 'cat secrets', 'cat .netrc', 'cat .credentials', 'cat .secrets', 'head -n 3 token', 'tail -f passwords', 'less api_key',
    'cat access_token', 'base64 refresh-token', 'cp credentials /tmp/x', 'cat < credentials', 'xargs cat secrets', 'env A=1 cat credentials',
    'timeout 5 cat secrets', '/bin/cat credentials', 'cat -- credentials', 'cat a.txt credentials',
    'grep foo credentials', 'grep -n -A 3 password secrets', 'grep -e token credentials', 'grep token -e x secrets', 'grep -f credentials src/a.js',
    'rg -t js foo secrets', 'rg --glob "*.ts" foo credentials', 'sed -n 1p credentials', 'sed -e 1p secrets', 'awk "{print}" credentials',
    'awk -F : "{print}" secrets', 'jq . credentials', 'jq -r .a secrets', 'jq -n --rawfile x credentials "$x"', 'jq --slurpfile x secrets -n .',
    'f=credentials; cat $f', 'cd /tmp && cat credentials',
  ]);
});

test('裸的 credentials、token、secrets 不是文件参数时照旧放行（搜索词、字段名、子命令）', () => {
  notBlocked([
    'rg token', 'rg -n token src', 'grep -rn secrets src', 'grep -A 3 token file.txt', 'grep -C 2 -m 5 credentials src/a.js',
    'rg -t js token', 'rg --type js credentials src', 'rg -g "*.ts" secrets src', 'grep -e token src/a.js', 'grep --regexp=secrets src/a.js',
    'echo secrets', 'jq .credentials data.json', 'jq -r .token data.json', 'sed -n /token/p src/a.js', `awk '$1=="secrets"' src/a.js`,
    'git log --oneline -- secrets', 'printf "%s\\n" token',
  ]);
});

test('fileArgs：模式 / 过滤表达式和文件参数的位置', () => {
  assert.deepEqual([...fileArgs(['grep', '-A', '3', 'tok', 'f']).files], [4]);
  assert.equal(fileArgs(['grep', '-A', '3', 'tok', 'f']).pattern, 3);
  assert.deepEqual([...fileArgs(['grep', 'a', '-e', 'b', 'c']).files].sort(), [1, 4]);
  assert.deepEqual([...fileArgs(['rg', '-nA3', 'x', 'y']).files], [3]);
  assert.deepEqual([...fileArgs(['jq', '--arg', 'a', 'b', '.x', 'f']).files], [5]);
  assert.equal(fileArgs(['jq', '--arg', 'a', 'b', '.x', 'f']).jqPath, 4);
  assert.equal(fileArgs(['jq', '.a | keys', 'f']).jqPath, -1);
  assert.equal(fileArgs(['jq', '-f', 'p.jq', '.env']).jqPath, -1);
  assert.deepEqual([...fileArgs(['jq', '-f', 'p.jq', '.env']).files].sort(), [2, 3]);
  assert.deepEqual([...fileArgs(['echo', 'credentials']).files], []);
});

// ---------- 3. jq ----------
test('jq .env：.env 是 jq 的过滤表达式，放行', () => {
  notBlocked([
    'jq .env', 'jq .env package.json', 'jq -r .env package.json', "jq '.env' package.json", 'jq -c ".env" a.json', 'jq .env.API_URL a.json',
    'jq .config.env a.json', 'cat a.json | jq .env', 'echo "{}" | jq -r .env', 'jq -r .env a.json && echo ok', 'jq --raw-output .envrc a.json',
    'cd /tmp && jq .env a.json',
  ]);
});

test('jq 真正读 .env 文件、或 jq 可能被换成别的程序时照旧拦', () => {
  blocked([
    'jq . .env', 'jq .env .env', 'jq -r .a .env.local', 'jq -f prog.jq .env', 'jq -n --rawfile x .env "$x"', 'cat .env | jq .',
    'jq() { cat "$1"; }; jq .env', 'function jq { cat "$1"; }; jq .env', 'alias jq=cat; jq .env', 'hash -p /bin/cat jq; jq .env',
    'PATH=/tmp/x:$PATH jq .env', 'cat \\\njq .env', './jq .env', 'jq . ~/.ssh/config.json', 'cat jq .env',
    // 审查反例：别的改 jq 指向的写法、here-doc 正文、数组字面量、解析失败
    'declare -n x=PATH; x=/tmp/e:$x; jq .env', 'BASH_ALIASES[jq]=cat; jq .env', 'BASH_CMDS[jq]=/bin/cat; jq .env',
    'printf -v PATH /tmp/e; jq .env', 'export PATH=/tmp/e:$PATH; jq .env', 'read PATH <<< /tmp/e; jq .env', 'shopt -s expand_aliases; jq .env',
    'xargs cat <<EOF\njq .env\nEOF', 'xargs cat <<< "jq .env"', 'a=(jq .env); cat ${a[1]}', 'eval "jq .env"', 'source x.sh; jq .env',
    'jq .env "unclosed', 'jq .env < .env', 'echo x\njq .env', 'echo ${BASH_CMDS[jq]:=/bin/cat}; jq .env', '{ jq .env; }',
  ]);
});

// ---------- 4. notices ----------
test('state.data.notices 只留最近 MAX_NOTICES 条，其余数据不动', () => {
  const file = path.join(tmp, 'state-a.json');
  const st = new State(file);
  st.data.notices = {};
  for (let i = 0; i < MAX_NOTICES + 50; i++) st.data.notices[`om_${i}`] = `t${i}`;
  st.data.tasks = { t1: { id: 't1' } };
  st.save();
  const back = new State(file).data;
  const ids = Object.keys(back.notices);
  assert.equal(ids.length, MAX_NOTICES);
  assert.equal(ids[0], 'om_50');
  assert.equal(back.notices[`om_${MAX_NOTICES + 49}`], `t${MAX_NOTICES + 49}`);
  assert.deepEqual(back.tasks, { t1: { id: 't1' } });
  // 没超上限时一条不丢；没有 notices 时照常保存
  const st2 = new State(path.join(tmp, 'state-b.json'));
  st2.data.notices = { om_a: 't1', om_b: 't2' };
  st2.save();
  assert.deepEqual(new State(st2.file).data.notices, { om_a: 't1', om_b: 't2' });
  const st3 = new State(path.join(tmp, 'state-c.json'));
  st3.save();
  assert.equal(new State(st3.file).data.notices, undefined);
});
