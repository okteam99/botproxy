// 合并脚本（<merge> 的后台部分）：快进 / 普通合并 / 冲突恢复 / 前置检查 / 验证 / 推送。全部用临时目录里的真 git 仓库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeBranch, describeMerge } from '../src/merge.mjs';

const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const head = (dir, ref = 'HEAD') => git(dir, 'rev-parse', ref);
const commit = (dir, file, content, msg = `改 ${file}`) => {
  fs.writeFileSync(path.join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return head(dir);
};

/** 主目录在 main 上有一个提交；remote=true 时再建一个 bare 远端并设好上游。 */
function mk({ remote = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-merge-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@t'], ['commit.gpgsign', 'false']]) git(repo, 'config', k, v);
  commit(repo, 'a.txt', 'base\n', 'init');
  let bare = '';
  if (remote) {
    bare = path.join(dir, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'push', '-q', '-u', 'origin', 'main');
  }
  return { dir, repo, bare };
}
/** 从当前 main 建一个分支并在上面提交，然后回到 main。 */
function branchWith(repo, name, file, content) {
  git(repo, 'checkout', '-q', '-b', name);
  const sha = commit(repo, file, content);
  git(repo, 'checkout', '-q', 'main');
  return sha;
}
const isClean = (repo) => git(repo, 'status', '--porcelain') === '';
const inMerge = (repo) => fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD'));

test('快进：成功，不产生合并提交，没要求推送就不推', async () => {
  const { repo } = mk({ remote: true });
  const before = head(repo);
  const tip = branchWith(repo, 'botproxy/x', 'b.txt', 'b\n');
  const logs = [];
  const r = await mergeBranch({ repo, branch: 'botproxy/x', log: (l) => logs.push(l) });
  assert.equal(r.status, 'merged');
  assert.equal(r.ff, true);
  assert.equal(r.target, 'main');
  assert.equal(r.commits, 1);
  assert.equal(r.before, before.slice(0, 7));
  assert.equal(r.after, tip.slice(0, 7));
  assert.equal(head(repo), tip);
  assert.equal(r.verify, null);
  assert.equal(r.pushed, false);
  assert.equal(r.pushSkipped, '');
  assert.equal(head(repo, 'origin/main'), before);
  assert.match(r.text, /已把分支 botproxy\/x 合并进.*main（快进，合进 1 个提交/);
  assert.match(r.text, /没有推送到远端（这次没有要求推送）/);
  assert.equal(r.text, describeMerge(r));
  assert.equal(logs.length, 1);
});

test('普通合并：两边各有提交、无冲突；仓库没配提交身份时用 botproxy 兜底', async () => {
  const { repo } = mk();
  branchWith(repo, 'botproxy/x', 'b.txt', 'b\n');
  const before = commit(repo, 'm.txt', 'm\n');
  git(repo, 'config', '--unset', 'user.name');
  git(repo, 'config', '--unset', 'user.email');
  git(repo, 'config', 'user.useConfigOnly', 'true');
  const env = { ...process.env };
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  let r;
  try { r = await mergeBranch({ repo, branch: 'botproxy/x' }); } finally { process.env = env; }
  assert.equal(r.status, 'merged');
  assert.equal(r.ff, false);
  assert.equal(r.commits, 1);
  assert.equal(head(repo, 'HEAD^1'), before);
  assert.ok(fs.existsSync(path.join(repo, 'b.txt')) && fs.existsSync(path.join(repo, 'm.txt')));
  assert.equal(git(repo, 'log', '-1', '--format=%an <%ae>'), 'botproxy <botproxy@localhost>');
  assert.ok(isClean(repo));
  assert.match(r.text, /普通合并，产生了一个合并提交/);
});

test('冲突：记下冲突文件，abort 后 HEAD、工作区、MERGE_HEAD 都恢复', async () => {
  const { repo } = mk({ remote: true });
  branchWith(repo, 'botproxy/x', 'a.txt', 'theirs\n');
  const before = commit(repo, 'a.txt', 'ours\n');
  const r = await mergeBranch({ repo, branch: 'botproxy/x', push: true, verify: 'true' });
  assert.equal(r.status, 'conflict');
  assert.deepEqual(r.conflicts, ['a.txt']);
  assert.equal(r.restored, true);
  assert.equal(r.pushed, false);
  assert.equal(head(repo), before);
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'ours\n');
  assert.ok(isClean(repo));
  assert.equal(inMerge(repo), false);
  assert.match(r.text, /有冲突，冲突的文件：a\.txt[\s\S]*git merge --abort[\s\S]*恢复到合并前/);
});

test('前置检查不满足：refused，什么都不动', async (t) => {
  await t.test('主目录有未提交的改动（未跟踪文件不算）', async () => {
    const { repo } = mk();
    branchWith(repo, 'botproxy/x', 'b.txt', 'b\n');
    const before = head(repo);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'dirty\n');
    const r = await mergeBranch({ repo, branch: 'botproxy/x', push: true });
    assert.equal(r.status, 'refused');
    assert.match(r.text, /没有合并，也没有改动任何东西：.*有未提交的改动（1 个文件：a\.txt）/);
    assert.equal(head(repo), before);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'dirty\n');
    assert.equal(r.pushed, false);
    // 只有未跟踪文件：照常合并
    git(repo, 'checkout', '-q', '--', 'a.txt');
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'u\n');
    assert.equal((await mergeBranch({ repo, branch: 'botproxy/x' })).status, 'merged');
    assert.ok(fs.existsSync(path.join(repo, 'untracked.txt')));
  });
  await t.test('有别的合并 / 变基在进行，或 index.lock 存在', async () => {
    const { repo } = mk();
    branchWith(repo, 'botproxy/x', 'b.txt', 'b\n');
    const before = head(repo);
    for (const [name, re] of [['MERGE_HEAD', /有一个合并正在进行/], ['rebase-merge', /变基正在进行/], ['index.lock', /index\.lock/]]) {
      const p = path.join(repo, '.git', name);
      fs.writeFileSync(p, before + '\n');
      const r = await mergeBranch({ repo, branch: 'botproxy/x' });
      assert.equal(r.status, 'refused', name);
      assert.match(r.text, re);
      assert.equal(head(repo), before);
      assert.ok(fs.existsSync(p)); // 别人的状态没被动
      fs.rmSync(p);
    }
  });
  await t.test('detached HEAD、分支不存在、分支就是当前分支、不是仓库、分支名不合法', async () => {
    const { repo, dir } = mk();
    branchWith(repo, 'botproxy/x', 'b.txt', 'b\n');
    assert.match((await mergeBranch({ repo, branch: 'botproxy/nope' })).text, /分支 botproxy\/nope 不存在/);
    assert.match((await mergeBranch({ repo, branch: 'main' })).text, /就是主目录当前所在的分支/);
    assert.equal((await mergeBranch({ repo, branch: '--abort' })).status, 'refused');
    assert.match((await mergeBranch({ repo: dir, branch: 'botproxy/x' })).text, /不是 git 仓库/);
    assert.match((await mergeBranch({ repo: path.join(dir, 'missing'), branch: 'botproxy/x' })).text, /不存在/);
    const before = head(repo);
    git(repo, 'checkout', '-q', '--detach');
    const r = await mergeBranch({ repo, branch: 'botproxy/x' });
    assert.equal(r.status, 'refused');
    assert.match(r.text, /detached HEAD/);
    assert.equal(head(repo), before);
  });
});

test('already：分支早已包含在当前分支里；要求推送且上游已有时不推', async () => {
  const { repo } = mk({ remote: true });
  branchWith(repo, 'botproxy/x', 'b.txt', 'b\n');
  assert.equal((await mergeBranch({ repo, branch: 'botproxy/x', push: true })).pushed, true);
  const before = head(repo);
  const r = await mergeBranch({ repo, branch: 'botproxy/x', push: true });
  assert.equal(r.status, 'already');
  assert.equal(r.commits, 0);
  assert.equal(r.pushed, false);
  assert.match(r.pushSkipped, /已经包含这些提交/);
  assert.equal(head(repo), before);
  assert.match(r.text, /早已包含在/);
});

test('already + push：先本地合并、之后再要求推送', async () => {
  // 快进合并过的（HEAD 就是任务分支的那棵树）：直接推
  const a = mk({ remote: true });
  const tip = branchWith(a.repo, 'botproxy/x', 'b.txt', 'b\n');
  await mergeBranch({ repo: a.repo, branch: 'botproxy/x' });
  const r1 = await mergeBranch({ repo: a.repo, branch: 'botproxy/x', push: true });
  assert.equal(r1.status, 'already');
  assert.equal(r1.pushed, true);
  assert.equal(head(a.bare, 'main'), tip);
  // 普通合并过的：没配验证不推；配了验证、通过才推；验证失败不回退任何东西
  const b = mk({ remote: true });
  branchWith(b.repo, 'botproxy/x', 'b.txt', 'b\n');
  commit(b.repo, 'm.txt', 'm\n');
  await mergeBranch({ repo: b.repo, branch: 'botproxy/x' });
  const merged = head(b.repo);
  const r2 = await mergeBranch({ repo: b.repo, branch: 'botproxy/x', push: true });
  assert.equal(r2.pushed, false);
  assert.match(r2.pushSkipped, /没有配置验证命令（router\.merge\.verify）/);
  const r3 = await mergeBranch({ repo: b.repo, branch: 'botproxy/x', push: true, verify: 'exit 1' });
  assert.equal(r3.status, 'already');
  assert.equal(r3.pushed, false);
  assert.equal(r3.verify.ok, false);
  assert.equal(head(b.repo), merged);
  const r4 = await mergeBranch({ repo: b.repo, branch: 'botproxy/x', push: true, verify: 'true' });
  assert.equal(r4.pushed, true);
  assert.equal(head(b.bare, 'main'), merged);
});

test('推送：快进后推到 bare 远端，报告范围；不需要验证', async () => {
  const { repo, bare } = mk({ remote: true });
  const before = head(repo);
  git(repo, 'checkout', '-q', '-b', 'botproxy/x');
  commit(repo, 'b.txt', 'b\n');
  const tip = commit(repo, 'c.txt', 'c\n');
  git(repo, 'checkout', '-q', 'main');
  const r = await mergeBranch({ repo, branch: 'botproxy/x', push: true, verify: 'exit 1' /* 快进不跑验证 */ });
  assert.equal(r.status, 'merged');
  assert.equal(r.verify, null);
  assert.equal(r.pushed, true);
  assert.deepEqual(r.push, { remote: 'origin', ref: 'main', from: before.slice(0, 7), to: tip.slice(0, 7), count: 2 });
  assert.equal(head(bare, 'main'), tip);
  assert.equal(head(repo, 'origin/main'), tip);
  assert.match(r.text, new RegExp(`已推送到 origin/main（${before.slice(0, 7)}\\.\\.${tip.slice(0, 7)}，2 个提交）`));
});

test('没有上游分支：本地合并，不推送并说明', async () => {
  const { repo } = mk();
  const tip = branchWith(repo, 'botproxy/x', 'b.txt', 'b\n');
  const r = await mergeBranch({ repo, branch: 'botproxy/x', push: true });
  assert.equal(r.status, 'merged');
  assert.equal(head(repo), tip);
  assert.equal(r.pushed, false);
  assert.match(r.pushSkipped, /没有设置上游分支/);
  assert.match(r.text, /没有推送：.*没有设置上游分支/);
});

test('非快进 + 没配验证：本地合并但不推送', async () => {
  const { repo, bare } = mk({ remote: true });
  const remoteBefore = head(bare, 'main');
  branchWith(repo, 'botproxy/x', 'b.txt', 'b\n');
  commit(repo, 'm.txt', 'm\n');
  const r = await mergeBranch({ repo, branch: 'botproxy/x', push: true });
  assert.equal(r.status, 'merged');
  assert.equal(r.ff, false);
  assert.equal(r.pushed, false);
  assert.match(r.pushSkipped, /不是快进的合并，没有配置验证命令（router\.merge\.verify），按规定没有推送/);
  assert.equal(head(bare, 'main'), remoteBefore);
  assert.ok(fs.existsSync(path.join(repo, 'b.txt')));
});

test('非快进 + 验证通过：推送；验证在合并后的主目录里跑，带 CI=1', async () => {
  const { repo, bare } = mk({ remote: true });
  branchWith(repo, 'botproxy/x', 'b.txt', 'b\n');
  commit(repo, 'm.txt', 'm\n');
  const r = await mergeBranch({ repo, branch: 'botproxy/x', push: true, verify: 'test -f b.txt && test -f m.txt && test "$CI" = 1 && echo all-good' });
  assert.equal(r.status, 'merged');
  assert.equal(r.verify.ok, true);
  assert.match(r.verify.tail, /all-good/);
  assert.equal(r.pushed, true);
  assert.equal(r.push.count, 3); // main 上的一个 + 分支上的一个 + 合并提交
  assert.equal(head(bare, 'main'), head(repo));
  assert.match(r.text, /验证命令「.*」通过/);
});

test('非快进 + 验证失败：回退到合并前，不推送，带验证输出', async () => {
  const { repo, bare } = mk({ remote: true });
  const remoteBefore = head(bare, 'main');
  branchWith(repo, 'botproxy/x', 'b.txt', 'b\n');
  const before = commit(repo, 'm.txt', 'm\n');
  const r = await mergeBranch({ repo, branch: 'botproxy/x', push: true, verify: 'echo 3 tests failed; exit 3' });
  assert.equal(r.status, 'verify-failed');
  assert.equal(r.restored, true);
  assert.equal(r.pushed, false);
  assert.equal(r.verify.ok, false);
  assert.equal(head(repo), before);
  assert.ok(!fs.existsSync(path.join(repo, 'b.txt')));
  assert.ok(isClean(repo));
  assert.equal(head(bare, 'main'), remoteBefore);
  assert.match(r.text, /验证没有通过[\s\S]*已撤销这次合并[\s\S]*3 tests failed/);
  // 没要求推送时同样验证、失败同样回退
  const r2 = await mergeBranch({ repo, branch: 'botproxy/x', verify: 'false' });
  assert.equal(r2.status, 'verify-failed');
  assert.equal(head(repo), before);
});

test('验证超时：算失败并回退，子进程被杀掉', async () => {
  const { repo } = mk();
  branchWith(repo, 'botproxy/x', 'b.txt', 'b\n');
  const before = commit(repo, 'm.txt', 'm\n');
  const t0 = Date.now();
  const r = await mergeBranch({ repo, branch: 'botproxy/x', verify: 'sleep 20', verifyTimeoutSec: 0.3 });
  assert.ok(Date.now() - t0 < 10_000);
  assert.equal(r.status, 'verify-failed');
  assert.equal(r.verify.timedOut, true);
  assert.equal(r.restored, true);
  assert.equal(head(repo), before);
  assert.match(r.text, /超时/);
});

test('远端有新提交导致推送被拒：本地保留合并，如实回报，不强推', async () => {
  const { repo, bare, dir } = mk({ remote: true });
  const other = path.join(dir, 'other');
  execFileSync('git', ['clone', '-q', bare, other]);
  for (const [k, v] of [['user.name', 'o'], ['user.email', 'o@o']]) git(other, 'config', k, v);
  const theirs = commit(other, 'o.txt', 'o\n');
  git(other, 'push', '-q', 'origin', 'main');
  const tip = branchWith(repo, 'botproxy/x', 'b.txt', 'b\n');
  const r = await mergeBranch({ repo, branch: 'botproxy/x', push: true });
  assert.equal(r.status, 'merged');
  assert.equal(head(repo), tip);
  assert.equal(r.pushed, false);
  assert.equal(r.push, null);
  assert.match(r.pushSkipped, /git push 被拒绝或失败.*没有自动 pull 或重试/);
  assert.equal(head(bare, 'main'), theirs);
  assert.match(r.text, /已把分支[\s\S]*没有推送：git push 被拒绝/);
});

test('主目录 + git worktree 的真实布局：合并正常；worktree 里没提交的改动会提醒', async () => {
  const { repo, dir } = mk();
  const wt = path.join(dir, 'wt', 'fix-it');
  git(repo, 'worktree', 'add', '-q', '-b', 'botproxy/fix-it', wt, 'HEAD');
  const tip = commit(wt, 'b.txt', 'b\n');
  fs.writeFileSync(path.join(wt, 'wip.txt'), 'not committed\n');
  fs.writeFileSync(path.join(wt, 'b.txt'), 'changed again\n');
  const r = await mergeBranch({ repo, branch: 'botproxy/fix-it', worktree: wt });
  assert.equal(r.status, 'merged');
  assert.equal(r.ff, true);
  assert.equal(head(repo), tip);
  assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8'), 'b\n');
  assert.equal(r.worktreeDirty, 2);
  assert.match(r.text, /还有 2 个文件的改动没有提交，这些不在这次合并里/);
  // 反过来：在 worktree 里（.git 是文件）作为主目录合并，前置检查同样有效
  git(repo, 'checkout', '-q', '-b', 'botproxy/other');
  commit(repo, 'c.txt', 'c\n');
  git(wt, 'checkout', '-q', '--', 'b.txt');
  const mh = path.resolve(wt, git(wt, 'rev-parse', '--git-path', 'MERGE_HEAD'));
  fs.writeFileSync(mh, tip + '\n');
  assert.match((await mergeBranch({ repo: wt, branch: 'botproxy/other' })).text, /有一个合并正在进行/);
  fs.rmSync(mh);
  const r2 = await mergeBranch({ repo: wt, branch: 'botproxy/other' });
  assert.equal(r2.status, 'merged');
  assert.equal(r2.target, 'botproxy/fix-it');
});

test('同一个仓库并发两次调用：串行执行，两个都合进去', async () => {
  const { repo } = mk();
  branchWith(repo, 'botproxy/one', 'one.txt', '1\n');
  branchWith(repo, 'botproxy/two', 'two.txt', '2\n');
  const [a, b] = await Promise.all([
    mergeBranch({ repo, branch: 'botproxy/one', verify: 'sleep 0.2' }),
    mergeBranch({ repo, branch: 'botproxy/two', verify: 'sleep 0.2' }),
  ]);
  assert.equal(a.status, 'merged');
  assert.equal(b.status, 'merged');
  assert.equal(a.ff, true);
  assert.equal(b.ff, false); // 第二个在第一个之后做，已经不能快进
  assert.equal(b.before, a.after);
  assert.ok(fs.existsSync(path.join(repo, 'one.txt')) && fs.existsSync(path.join(repo, 'two.txt')));
  assert.ok(isClean(repo));
  // 不同仓库互不等待
  const x = mk(); const y = mk();
  branchWith(x.repo, 'botproxy/x', 'b.txt', 'b\n'); commit(x.repo, 'm.txt', 'm\n');
  branchWith(y.repo, 'botproxy/x', 'b.txt', 'b\n');
  let yDone = 0;
  const px = mergeBranch({ repo: x.repo, branch: 'botproxy/x', verify: 'sleep 1' }).then((r) => ({ r, at: Date.now() }));
  const py = mergeBranch({ repo: y.repo, branch: 'botproxy/x' }).then((r) => { yDone = Date.now(); return r; });
  const [rx] = await Promise.all([px, py]);
  assert.ok(yDone < rx.at);
});

test('永不抛错：参数缺失、日志函数抛错都只返回结果', async () => {
  assert.equal((await mergeBranch()).status, 'refused');
  assert.equal((await mergeBranch({ repo: '/nonexistent-zzz', branch: 'x' })).status, 'refused');
  const { repo } = mk();
  branchWith(repo, 'botproxy/x', 'b.txt', 'b\n');
  const r = await mergeBranch({ repo, branch: 'botproxy/x', log: () => { throw new Error('log broke'); } });
  assert.equal(r.status, 'merged');
});
