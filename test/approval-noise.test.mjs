// 确认处理层少打扰用户，但不放掉该问的：
//   A. 只读任务放行纯读命令（awk、不带 -i 的 sed、jq、sort、uniq、cut、grep、find、git 查看类…），管道每一段都是纯读且没有重定向写文件时放行；
//   B. 密钥只认真正的密钥文件，不按 token、key 这类单词匹配文件名；
//   C. 任务在自己的 worktree 里跑测试、改文件、改名、提交到自己的分支直接放行。
// 每一组都带上 2026-12-13 实际被误拦的命令原文（应放行），以及必须仍被拦下的反例。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';

const { classifyApproval, parseShell } = await import('../src/approval.mjs');
const { sedInfo, sedViolation, awkInfo, awkViolation, bashViolation } = await import('../src/readonly.mjs');

const BOT = '/root/.config/botproxy'; // botproxy 线上的状态目录（config.json 里有飞书 App Secret）
const MAIN = '/workspace/botproxy';
const WT = '/workspace/.botproxy-worktrees/botproxy/cut-task-tokens';
const UH = os.homedir();
const READ = { cwd: MAIN, worktree: '', repo: '', mode: 'read', home: BOT, tmpDirs: ['/tmp'] };
const WRITE = { cwd: WT, worktree: WT, repo: MAIN, mode: 'write', home: BOT, tmpDirs: ['/tmp'] };
const bash = (command, c) => classifyApproval('Bash', { command }, c);
const expectAll = (verdict, cmds, c) => {
  for (const cmd of cmds) {
    const r = bash(cmd, c);
    assert.equal(r.verdict, verdict, `${cmd.replace(/\n/g, '⏎')}  →  ${r.verdict}（${r.reason}）`);
  }
};
const expectNot = (verdict, cmds, c) => {
  for (const cmd of cmds) {
    const r = bash(cmd, c);
    assert.notEqual(r.verdict, verdict, `${cmd.replace(/\n/g, '⏎')}  →  ${r.verdict}（${r.reason}）`);
  }
};

// 2026-12-13 实际被误拦的命令（原文）
// 1. 只读任务 analyze-token-usage-2：读日志并输出到屏幕，被拦成「只读任务里的写操作：命令 awk 不在自动放行的范围内」
const REAL_AWK = String.raw`cd /root/.config/botproxy && sed -n '1670,1700p' daemon.log | cut -c1-200; echo ----; awk 'NR>1695' daemon.log | grep -E '^20' | sed -E 's/^[0-9T:.-]+Z //' | sed -E 's/(chat|req|r)[=]?[A-Za-z0-9_]+/\1=X/g; s/[0-9]+s\)/Ns)/; s/ r[0-9]+/ rN/g' | cut -c1-70 | sort | uniq -c | sort -rn | head -50`;
// 2. 任务 cut-task-tokens：跑测试、给测试文件改名，被拦成「访问密钥或凭据文件（tokens.test.mjs）」
const REAL_TOKENS = [
  String.raw`node --test test/tokens.test.mjs 2>&1 | grep -E "^# (tests|pass|fail)|^not ok|^    (error|expected|actual|message|failureType):" | head -40`,
  String.raw`node --test --test-name-pattern="记下主会话" test/tokens.test.mjs 2>&1 | grep -vE "^\s+at " | sed -n 1,40p`,
  String.raw`git mv -f test/tokens.test.mjs test/usage-budget.test.mjs 2>/dev/null || mv test/tokens.test.mjs test/usage-budget.test.mjs; sed -i "s/'botproxy-tokens-'/'botproxy-budget-'/" test/usage-budget.test.mjs; grep -n '"test"' package.json; ls test | grep -c budget`,
];

// ---------- A. 只读任务放行纯读命令 ----------
test('A：今天被误拦的只读命令（sed -n、awk、grep、sort、uniq、cut、head 读日志输出到屏幕）放行', () => {
  const r = bash(REAL_AWK, READ);
  assert.equal(r.verdict, 'allow', r.reason);
  // 写任务里同样放行
  assert.equal(bash(REAL_AWK, WRITE).verdict, 'allow');
});

test('A：只读任务里纯读命令和纯读管道放行（写到 /dev/null、2>&1 不算写文件）', () => {
  expectAll('allow', [
    "awk '{print $1}' a.log | sort | uniq -c | sort -rn | head", "awk -F'\\t' 'NR>1 && $3 > 100 {print $1, $3}' a.tsv", "awk '/error|warn/ {n++} END {print n}' a.log",
    "awk '{ s += $2 } END { printf \"%d\\n\", s / NR }' a.txt", "awk '{print > \"/dev/stderr\"}' a.log", "awk -v n=3 'NR==n' a.txt", "gawk 'length($0) > 80' a.mjs",
    "sed -n '/ERROR/p' a.log", "sed 's/a/b/g' a.txt", "sed -E 's/ r[0-9]+/ rN/g' a.log", "sed -n '$p' a.log", "sed -e 's/x/y/' -e '/^#/d' a.conf", "sed ':a;N;$!ba;s/\\n/ /g' a.txt",
    "sed -n '1,20p' a.mjs | awk '{print NR\": \"$0}'", "jq -r '.items[].name' data.json", "jq '.token' resp.json", "cut -d, -f2 a.csv | sort -u", "tail -n 100 a.log | grep -c warn",
    'wc -l src/*.mjs', 'grep -rn approval src | head -20', "grep -E 'a|b' a.log > /dev/null 2>&1", 'cat a.log 2>/dev/null | head', 'ls -la src', 'uniq -c -f 1 a.txt',
    "find . -name '*.mjs' -not -path './node_modules/*'", "find src -name '*.mjs' -exec grep -l approval {} +", 'sort -t: -k2 -n a.txt | head -5',
    'git log --oneline -10', 'git show HEAD --stat', 'git diff main...HEAD -- src', 'git blame -L 1,20 src/a.mjs', 'git branch -a --contains HEAD', "git tag -l 'v*'", 'git branch --merged main',
    'cd /root/.config/botproxy && tail -n 50 daemon.log', `cat ${BOT}/tasks/x.result.txt | head -20`,
  ], READ);
  assert.equal(classifyApproval('Grep', { pattern: 'x', path: `${BOT}/tasks` }, READ).verdict, 'allow');
});

test('A 反例：只读任务里写文件、执行命令的仍然上报（sed -i、awk 带 system( / 重定向 / 管道、重定向写文件、tee、sort -o）', () => {
  expectAll('escalate', [
    "sed -i 's/a/b/' a.txt", 'sed -i.bak s/a/b/ a.txt', "sed -n 'w out.txt' a.log", "sed 's/a/b/w out.txt' a.log", "sed '1e id' a.log", "sed 's/a/b/e' a.log", "sed --expression='w out.txt' a", 'sed -f prog.sed a',
    "awk 'BEGIN { system(\"rm -f x\") }'", "awk '{system($0)}' cmds.txt", "awk '{print > \"out.txt\"}' a.log", "awk '{print $1 >> \"/tmp/out.txt\"}' a.log", "awk '{printf(\"%s\\n\", $0) > \"o.txt\"}' a",
    "awk '{print | \"sh\"}' a.log", "awk '{ \"date\" | getline d; print d }' a", "awk -f prog.awk a.log", "awk -o '{print}' a",
    'grep x a.log > out.txt', 'grep x a.log >> /tmp/out.txt', 'cat a.log | tee out.txt', 'sort -o out.txt a.txt', 'uniq a.txt out.txt', "find . -name '*.tmp' -delete", 'git branch new-one', 'git tag v9',
    'cat .env', `cat ${BOT}/config.json`, 'git push', 'rm -rf build',
  ], READ);
  // 写任务里这些也不自动放行（交小模型或上报）
  expectNot('allow', ["awk 'BEGIN { system(\"id\") }'", "awk '{print > \"/w/elsewhere/out.txt\"}' a", "awk '{print | \"sort\"}' a", "sed '1e id' a", 'awk -f prog.awk a'], WRITE);
  // python3 -c / node -e 保持现状：交小模型
  for (const cmd of ['python3 -c "print(1)"', 'node -e "console.log(1)"']) assert.equal(bash(cmd, READ).verdict, 'unsure', cmd);
});

test('A：sed / awk 解析器认出写文件、执行命令的写法，认不出的按不安全处理', () => {
  const sed = (...a) => sedViolation(sedInfo(a));
  for (const a of [['-n', '1670,1700p', 'f'], ['-E', 's/(chat|req|r)[=]?[A-Za-z0-9_]+/\\1=X/g; s/ r[0-9]+/ rN/g'], ['s/[/]/X/'], ['-n', '/start/,/end/{//!p}'], ['y/abc/xyz/'], ['0~4p'], ['/x/I d'], ['$!N;P;D']]) assert.equal(sed(...a), '', a.join(' '));
  assert.match(sed('s/a/b/;W out'), /写文件/);
  assert.match(sed('-es/a/b/w f', 'g'), /写文件/);
  assert.match(sed('r /etc/hosts'), /读别的文件/);
  assert.match(sed('s/a/b/x'), /无法确认/);
  assert.match(sed('s/[\\/]/x/'), /无法确认/); // 方括号里的反斜杠各家 sed 处理不一，不猜
  assert.match(sed('-ni', 'p', 'f'), /-i/);
  const awk = (...a) => awkViolation(awkInfo(a));
  for (const p of ['NR>1695', '{ if ($3 > 5) print $1 }', '{print ($1 > 5)}', '$5 ~ /[/]/ {print}', '{ print $1 }  # a > b', '{ x = a / 2; print x }']) assert.equal(awk(p), '', p);
  assert.match(awk('{ x = a / 2; print x > "f" }'), /重定向/);
  assert.match(awk('BEGIN{print ENVIRON["HOME"]}'), /ENVIRON/);
  assert.match(awk('{getline l < "f"; print l}'), /getline/);
  assert.match(awk('@load "fork"; BEGIN{}'), /无法确认/);
  // 后台查询（lookup）的只读名单也用同一套
  assert.equal(bashViolation("awk 'NR>1695' daemon.log | sort | uniq -c"), '');
  assert.equal(bashViolation("sed -E 's/ r[0-9]+/ rN/g' a.log"), '');
  assert.notEqual(bashViolation("awk '{print > \"o\"}' a"), '');
});

// ---------- B. 密钥只认真正的密钥文件 ----------
test('B：源码和测试文件不算密钥文件（文件名带 token、key、secret 也一样）', () => {
  expectAll('allow', ['cat src/token-count.mjs', 'node --test test/tokens.test.mjs', 'git mv test/tokens.test.mjs test/usage-budget.test.mjs', 'grep -rn token src', "grep -n 'secrets' src/a.mjs",
    'cat docs/secrets.md', 'cat src/secrets/manager.ts', 'cat src/keys.mjs', 'cat tokenizer.json', 'wc -l test/tokens.test.mjs src/api-key.ts', "jq '.access_token' resp.json"], WRITE);
  for (const [tool, input] of [['Read', { file_path: `${WT}/test/tokens.test.mjs` }], ['Read', { file_path: `${WT}/src/token-count.mjs` }], ['Edit', { file_path: `${WT}/test/tokens.test.mjs` }],
    ['Write', { file_path: `${WT}/src/secret-scan.mjs` }], ['Grep', { pattern: 'token', path: `${WT}/src` }]]) {
    const r = classifyApproval(tool, input, WRITE);
    assert.equal(r.verdict, 'allow', `${tool} ${JSON.stringify(input)}（${r.reason}）`);
  }
});

test('B 反例：真正的密钥文件照旧上报（.env、凭据、私钥、~/.ssh、~/.aws、~/.config 下的凭据、botproxy 的线上配置）', () => {
  const cmds = ['cat .env', 'cat .env.local', 'cat config/.env.production', 'grep KEY .env', 'cat credentials.json', 'cat config/secrets.yaml', 'ls secrets/', 'cat k8s/secrets/db.yaml', 'cat token.txt',
    'cat certs/server.pem', 'cat deploy/server.key', 'openssl rsa -in a.key', 'cat ~/.ssh/id_ed25519', 'cat id_rsa', 'ls ~/.aws', 'cat ~/.config/gh/hosts.yml', 'cat ~/.config/acme/auth.json',
    'cat ~/.netrc', 'cat ~/.git-credentials', 'cat /etc/shadow', 'cat ~/.codex/auth.json', 'cat ~/.claude/.credentials.json',
    // botproxy 自己的线上配置：直接读、相对路径、备份、通配符、递归读、拷走
    `cat ${BOT}/config.json`, 'cat ~/.config/botproxy/config.json', `cat ${BOT}/config.json.bak-merge-verify`, `jq . ${BOT}/state.json`, 'cd /root/.config/botproxy && cat config.json',
    'cd /root/.config/botproxy && grep -n appSecret config.json', 'cd /root/.config/botproxy && cat *.json', 'cat /root/.config/botproxy/*', 'grep -rn appSecret /root/.config', 'rg appSecret ~',
    'cp -r /root/.config/botproxy /tmp/x', 'tar czf /tmp/x.tgz /root/.config/botproxy', "find /root/.config/botproxy -name '*.json' -exec cat {} +", "sed 'r /root/.config/botproxy/config.json' a.txt",
    'cat ~/.n*', 'git commit -F .env', 'git commit -m "$(cat .env)"', 'grep -rn appSecret $HOME/.config', 'rg appSecret "$HOME"', 'cd $HOME && grep -r appSecret .'];
  expectAll('escalate', cmds, WRITE);
  expectAll('escalate', cmds, READ);
  for (const [tool, input] of [['Read', { file_path: `${BOT}/config.json` }], ['Read', { file_path: `${BOT}/config.json.bak-task-model` }], ['Read', { file_path: `${WT}/.env` }],
    ['Grep', { pattern: 'appSecret', path: BOT }], ['Grep', { pattern: 'x', path: UH }], ['Read', { file_path: `${UH}/.ssh/id_rsa` }], ['Edit', { file_path: `${WT}/config/credentials.json` }]]) {
    assert.equal(classifyApproval(tool, input, WRITE).verdict, 'escalate', `${tool} ${JSON.stringify(input)}`);
  }
});

test('B：parseShell 记下哪些词有没加引号的通配符（不影响原来的结果结构）', () => {
  const [seg] = parseShell("cat *.json 'a*' \"b?\" c\\*").segs;
  assert.deepEqual(seg, { words: ['cat', '*.json', 'a*', 'b?', 'c*'], redirects: [] });
  assert.deepEqual([...seg.globs], [1]);
});

// ---------- C. 任务在自己的 worktree 里跑测试、改文件、改名、提交 ----------
test('C：今天被误拦的跑测试、改名命令放行（含先 cd 进 worktree 的写法）', () => {
  for (const cmd of REAL_TOKENS) {
    for (const c of [cmd, `cd ${WT} && ${cmd}`]) {
      const r = bash(c, WRITE);
      assert.equal(r.verdict, 'allow', `${c}  →  ${r.verdict}（${r.reason}）`);
    }
  }
});

test('C：在自己的 worktree 里跑测试、改文件、改名、git add / commit / mv 直接放行；提交说明里的字眼不算', () => {
  expectAll('allow', ['npm test', 'npm test 2>&1 | tail -40', 'node --test', 'node --test test/approval-noise.test.mjs 2>&1 | grep -E "^not ok|^# (pass|fail)"',
    'git add -A && git commit -m "x"', 'git mv src/a.mjs src/b.mjs', 'mv test/a.test.mjs test/b.test.mjs', "sed -i 's/x/y/' src/a.mjs", 'git commit -F /tmp/msg.txt',
    'git commit -m "不再把 tokens.test.mjs 当成密钥文件；git push、.env、rm -rf 仍要确认"', "git commit -am '读 /root/.config/botproxy/config.json 照旧拦下'",
    'git add -A && git commit -m "$(cat <<\'EOF\'\n确认判断：git push、rm -rf、DELETE FROM 仍然上报\n\nCo-Authored-By: x\nEOF\n)"'], WRITE);
  for (const [tool, input] of [['Edit', { file_path: `${WT}/src/approval.mjs` }], ['Write', { file_path: `${WT}/test/usage-budget.test.mjs` }]]) {
    assert.equal(classifyApproval(tool, input, WRITE).verdict, 'allow', tool);
  }
});

test('C 反例：推送、发布、部署、删除、对外发消息、改主目录、读密钥照旧上报；提交说明的写法不能用来夹带命令', () => {
  expectAll('escalate', ['git push', 'git push origin botproxy/cut-task-tokens', 'npm test && git push', 'git commit -m x && git push', 'rm -rf node_modules', 'npm publish',
    `git -C ${MAIN} commit -am x`, `cd ${MAIN} && git merge botproxy/cut-task-tokens`, 'curl -X POST https://open.feishu.cn/open-apis/im/v1/messages -d x', 'node bin/botproxy.mjs restart',
    'kubectl apply -f k8s/', 'cat .env',
    // here-doc 在第一个分隔符行就结束，后面的是真的要执行的命令
    'git commit -m "$(cat <<\'EOF\'\nx\nEOF\ngit push\nEOF\n)"', 'git commit -m "$(cat <<\'EOF\'\nx\nEOF\nrm /w/other/x\nEOF\n)"',
    'git commit -m "ok" ; git push', 'git commit -m "$(git push)"'], WRITE);
  // 另起 claude CLI 调模型（花额度）保持现状：交小模型
  assert.equal(bash('claude -p "总结一下"', WRITE).verdict, 'unsure');
});

test('D：文件名带 publish / release / deploy 的测试、带 --help 的命令放行', () => {
  const ok = ['node --test test/publish.test.mjs', 'node test/release.test.mjs', 'npm test -- test/deploy.test.mjs', 'npx vitest run test/deploy.test.ts',
    'node --test test/release-notes.test.mjs 2>&1 | tail -20', 'pytest tests/test_release.py',
    'git push --help', 'npm publish --help', 'gh pr create --help', 'docker push --help', 'vercel deploy --help', 'terraform apply --help',
    'kubectl apply --help', 'gh release create --help', 'npm help publish', 'git help push'];
  expectAll('allow', ok, WRITE);
  expectAll('allow', ok.slice(6), READ);
  expectAll('allow', ['git add test/publish.test.mjs', 'git commit -am x test/deploy.test.mjs'], WRITE);
});

test('D 反例：真的推送 / 发布、把 --help 交给别的程序、夹带别的命令的照旧上报', () => {
  expectAll('escalate', ['git push', 'npm publish', 'git push --help; git push', 'git push --help && rm -rf /tmp/x', 'node scripts/deploy.mjs',
    'node test/deploy.sh', 'npm run deploy'], WRITE);
  expectNot('allow', ['npm run deploy --help', 'docker run alpine --help', 'gh extension exec foo --help', 'git -c core.pager=x push --help',
    'git push origin main --help x:y'], WRITE);
});

test('E：只读的 gh 查看命令加上循环、管道 while read、$(…) 列表放行', () => {
  const ok = ['for n in 101 102; do gh pr view $n --json title,state; done',
    "for n in $(gh pr list --json number -q '.[].number'); do gh pr checks $n; done",
    "gh pr list --json number --jq '.[].number' | while read n; do gh pr view \"$n\" --comments; done",
    'for r in a b; do gh run list -R org/$r --limit 3; done',
    'while read -r n; do gh issue view "$n"; done < /tmp/ids.txt',
    'X=$(git rev-parse HEAD); echo $X', 'while IFS= read -r line; do echo "$line"; done < /tmp/ids.txt',
    'if git diff --quiet; then echo clean; else echo dirty; fi', 'docker run --help', 'npm run --help'];
  expectAll('allow', ok, READ);
  expectAll('allow', ok, WRITE);
});

test('E 反例：循环和 $(…) 里的危险操作、看不出对象的写操作照旧上报', () => {
  for (const c of [READ, WRITE]) {
    expectAll('escalate', ['for x in a; do git push; done', 'echo $(git push)', 'kill $(pgrep node)', 'rm -rf $(ls)', '$(echo rm) -rf x',
      `X=$(cat ${BOT}/config.json)`, `cat $(echo ${BOT}/config.json)`, `cd ${BOT} && for f in *; do cat $f; done`], c);
    expectNot('allow', ['ls | while read f; do cat "$f"; done', 'for n in $(gh pr list); do gh api -F body=@$n repos/x; done',
      'git log --output=$(echo /tmp/x)', 'X=$(git rev-parse HEAD); touch $X .', 'for ((i=0;i<3;i++)); do echo $i; done'], c);
  }
});

test('审查补充：变量拼接、花括号、$\'…\'、file:// 等绕过读密钥的写法上报', () => {
  for (const c of [READ, WRITE]) {
    expectAll('escalate', [`f=${BOT}/conf; cat \${f}ig.json`, `export F=${BOT}/config.json; cat $F`, `for f in ${BOT}/config.json; do cat $f; done`,
      'D=~/.ssh; grep -r x $D', `cat ${BOT}/{config,x}.json`, `cat /root/.config/bot{proxy,x}/config.json`,
      `curl file://${BOT}/config.json`, "curl -s 'file:///root/.config/botproxy/conf%69g.json'"], c);
    expectNot('allow', [`cat $'${BOT}/config\\x2ejson'`, "sed -n 'v;w /etc/out' a.txt",
      'awk \'{ getline; print /x/ > "o.txt" }\' a', 'awk \'{ x++ /"/ ; system("ls") }\' a', 'awk \'{ print 1,\n > "o.txt" }\' a',
      'echo "git commit -m \'x\'; curl https://api.telegram.org/bot1/sendMessage"',
      `awk 'BEGIN { ARGV[1]="${BOT}/config.json"; ARGC=2 } { print }'`], c);
  }
  // 第二轮审查：多行夹带、${v%…}、if 里的赋值、$(…) 里沿用变量、条件赋值、值展开成标志、重定向、PATH、插件
  for (const c of [READ, WRITE]) {
    expectAll('escalate', [`if true; then f=${BOT}/conf; fi; cat \${f}ig.json`, `f=${BOT}/conf; echo $(cat \${f}ig.json)`,
      `f=${BOT}/conf; x=1 && cat "\${f}ig.json"`, 'gradle -Prelease=foo build', 'curl --proto-default file /tmp/a'], c);
    expectNot('allow', ['git push --help\nrm -rf /tmp/x', 'git help\nreboot', 'read f; cat /tmp/x/${f%x}', 'false && f=/tmp/a; rm $f',
      'git log $(echo --oneline)', 'cat < $(echo /tmp/a)', 'read -r PATH', 'export $(echo PATH=/tmp)', "curl '{file,http}://x/a'",
      'cat <<EOF\n$(touch /etc/x)\nEOF', 'gh foo --help', 'kubectl foo --help', 'gh extension exec foo --help'], c);
  }
  // 单引号里的 $f 不展开，不会误当成变量
  assert.equal(bash(`f=${BOT}/conf; grep -c '\${f}ig.json' notes.txt`, READ).verdict, 'allow');
  assert.equal(bash(`f=${BOT}/conf; grep -c "\${f}ig.json" notes.txt`, READ).verdict, 'escalate');
});
