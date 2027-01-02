// 任务分支的内容有没有着落：只报真正缺的提交和文件；查不了的如实说，不当成没问题。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-landed-')));
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' });
const { git, createWorktree } = await import('../src/worktree.mjs');
const { checkMerge } = await import('../src/merge-check.mjs');
const { mergeBranch } = await import('../src/merge.mjs');

let seq = 0;
/** 远端有 main 和 staging，本机主目录在 staging 上；other 是别人的 clone，用来在远端合并、提交。 */
function setup() {
  const dir = path.join(tmp, `p${++seq}`);
  const [bare, repo, other] = ['remote.git', 'repo', 'other'].map((n) => path.join(dir, n));
  fs.mkdirSync(repo, { recursive: true });
  git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  git(repo, 'init', '-q', '-b', 'main');
  const put = (at, file, text, msg = `改 ${file}`) => {
    fs.mkdirSync(path.dirname(path.join(at, file)), { recursive: true });
    fs.writeFileSync(path.join(at, file), text);
    git(at, 'add', '-A');
    git(at, 'commit', '-qm', msg);
    return git(at, 'rev-parse', 'HEAD');
  };
  put(repo, 'app.txt', 'a\nb\nc\nd\ne\nf\ng\n', 'init');
  put(repo, 'deploy/prod.yaml', 'image: 1\n', 'init deploy');
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'push', '-q', 'origin', 'main', 'main:staging');
  git(repo, 'fetch', '-q', 'origin');
  git(repo, 'switch', '-q', '-c', 'staging', '--track', 'origin/staging');
  git(dir, 'clone', '-q', bare, other);
  const wt = createWorktree({ repo, worktreeRoot: path.join(dir, 'wt'), id: 'task' });
  /** 在远端的某个分支上做事并推上去。 */
  const on = (branch, fn) => {
    git(other, 'fetch', '-q', 'origin');
    git(other, 'switch', '-q', '-C', branch, `origin/${branch}`);
    const r = fn(other);
    git(other, 'push', '-q', 'origin', branch);
    return r;
  };
  const push = () => git(wt.path, 'push', '-q', 'origin', wt.branch);
  const pull = (branch) => { git(wt.path, 'fetch', '-q', 'origin'); git(wt.path, 'merge', '-q', '--no-ff', '-m', `Merge ${branch}`, `origin/${branch}`); };
  const mergeTask = (at) => git(at, 'merge', '-q', '--no-ff', '-m', 'MR', `origin/${wt.branch}`);
  const squashTask = (at) => { git(at, 'merge', '--squash', `origin/${wt.branch}`); git(at, 'commit', '-qm', 'squash'); };
  return { repo, other, wt, put, on, push, pull, mergeTask, squashTask, bare, check: () => checkMerge(wt) };
}
const short = (sha) => sha.slice(0, 9);

/** 发布过几次：staging 有了新提交，合进 main，CI 在 main 上写回镜像版本（这些从不回到 staging）。 */
function releases({ on, put }, n) {
  for (let i = 0; i < n; i++) {
    on('staging', (d) => put(d, `feature-${i}.txt`, 'x'));
    on('main', (d) => {
      git(d, 'merge', '-q', '--no-ff', '-m', `Release ${i}`, 'origin/staging');
      for (let j = 0; j < 4; j++) put(d, 'deploy/prod.yaml', `image: ${i}-${j}\n`, `ci: update image to ${i}-${j}`);
    });
  }
}

test('实例一：不在 staging 的全是发布合并、CI 写回和等价补丁 → 视为已了结', async () => {
  const s = setup();
  releases(s, 4);
  s.pull('main');
  const docs = [s.put(s.wt.path, 'docs/a.md', '一\n', 'docs: 上线记录'), s.put(s.wt.path, 'docs/b.md', '二\n', 'docs: 补验')];
  s.push();
  s.on('staging', (d) => { s.put(d, 'x.txt', 'x'); git(d, 'cherry-pick', ...docs); s.put(d, 'docs/a.md', '后来又改了\n'); });
  const r = await s.check();
  assert.ok(Number(git(s.repo, 'rev-list', '--count', `origin/staging..${s.wt.branch}`)) > 20); // 以前报的就是这个数
  assert.equal(r.blocker, undefined);
  assert.equal(r.landed, true);
  assert.equal(r.remoteMerged, false); // CI 写回的内容确实不在 staging：要合并时不能当成已经合过
  assert.match(r.note, /内容都已在 origin\/main 里，没有全部进 origin\/staging/);
});

test('实例二：只有一条文档哪里都没有 → 只列这一条和它的文件，已在 main 的不提', async () => {
  const s = setup();
  s.put(s.wt.path, 'docs/log.md', '实测\n', 'docs: staging 实测结果');
  s.push();
  releases(s, 2);
  s.on('main', s.mergeTask);
  s.on('staging', (d) => s.put(d, 'x.txt', 'x'));
  s.pull('main');
  s.pull('staging');
  const lost = s.put(s.wt.path, 'docs/log.md', '实测\n已上生产\n', 'docs: 补回退办法');
  const r = await s.check();
  assert.equal(r.landed, undefined);
  assert.equal(r.blocker, `分支 ${s.wt.branch} 有 1 个提交还没合并进上游 origin/staging（origin/main 里也没有）：${short(lost)}「docs: 补回退办法」（docs/log.md）`);
});

test('只合进 main、没进 staging：算有着落，但系统合并到 staging 时照样合', async () => {
  const s = setup();
  s.put(s.wt.path, 'new.txt', 'new');
  s.push();
  s.on('main', s.mergeTask);
  assert.equal((await s.check()).landed, true);
  const r = await mergeBranch({ repo: s.repo, branch: s.wt.branch });
  assert.equal(r.status, 'merged', r.text);
  assert.equal(fs.existsSync(path.join(s.repo, 'new.txt')), true);
});

test('没有手工改动的合并提交不算缺；有手工改动的说判断不了并列出文件，改动进去之后放行', async () => {
  const s = setup();
  s.put(s.wt.path, 'app.txt', 'a\nb\nc\n任务改的\ne\nf\ng\n', '改第四行');
  s.on('staging', (d) => s.put(d, 'app.txt', 'a\nb\nc\n别人改的\ne\nf\ng\n', '也改第四行'));
  git(s.wt.path, 'fetch', '-q', 'origin');
  assert.throws(() => git(s.wt.path, 'merge', '-q', 'origin/staging'));
  s.put(s.wt.path, 'app.txt', 'a\nb\nc\n两边都要\ne\nf\ng\n', '解决冲突');
  let r = await s.check();
  assert.match(r.blocker, /有 1 个提交判断不了是否已合并进上游 origin\/staging[^：]*：[0-9a-f]{9}「解决冲突」（合并提交里有手工改动：app\.txt）/);
  s.push();
  s.on('staging', s.squashTask);
  r = await s.check();
  assert.equal(r.blocker, undefined);
  assert.equal(r.remoteMerged, true);
});

test('自动合并时夹带的改动（没有冲突也改了内容）不会被当成普通合并提交放过', async () => {
  const s = setup();
  s.put(s.wt.path, 'one.txt', '1');
  s.push();
  s.on('staging', s.mergeTask);
  s.on('staging', (d) => s.put(d, 'two.txt', '2'));
  git(s.wt.path, 'fetch', '-q', 'origin');
  git(s.wt.path, 'merge', '-q', '--no-ff', '--no-commit', 'origin/staging');
  s.put(s.wt.path, 'sneaky.txt', '夹带', 'Merge staging');
  assert.match((await s.check()).blocker, /判断不了[\s\S]*合并提交里有手工改动：sneaky\.txt/);
});

test('squash 之后同样的行又被改掉：认得出来；squash 之后任务分支又加的提交照样报缺，只报它', async () => {
  const s = setup();
  s.put(s.wt.path, 'one.txt', '1');
  s.put(s.wt.path, 'two.txt', '2');
  s.push();
  s.on('staging', s.squashTask);
  s.on('staging', (d) => s.put(d, 'one.txt', '被覆盖'));
  assert.equal((await s.check()).remoteMerged, true);
  const more = s.put(s.wt.path, 'three.txt', '3', '后来加的');
  const r = await s.check();
  assert.match(r.blocker, new RegExp(`有 1 个提交还没合并进[^：]*：${short(more)}「后来加的」（three\\.txt）$`));
});

test('反例：上游把文件改了名、或删了，任务对它的改动没进去，不能因为旧路径对得上就放行', async () => {
  const s = setup();
  const c = s.put(s.wt.path, 'app.txt', 'a\nb\nc\n任务改的\ne\nf\ng\n', '改第四行');
  s.on('staging', (d) => { git(d, 'mv', 'app.txt', 'main.txt'); git(d, 'commit', '-qm', '改名'); });
  assert.match((await s.check()).blocker, new RegExp(`${short(c)}「改第四行」（app\\.txt）`));
  // 任务删了文件，上游却改了它：删除没有进去
  const d = setup();
  git(d.wt.path, 'rm', '-q', 'app.txt');
  git(d.wt.path, 'commit', '-qm', '删掉');
  d.on('staging', (o) => d.put(o, 'app.txt', '又改了\n'));
  assert.match((await d.check()).blocker, /「删掉」（app\.txt）/);
});

test('反例：只推到别的分支（任务分支自己、别人的特性分支）不算有着落', async () => {
  const s = setup();
  s.put(s.wt.path, 'new.txt', 'new');
  s.push();
  git(s.wt.path, 'push', '-q', 'origin', `${s.wt.branch}:refs/heads/feature-x`);
  git(s.repo, 'fetch', '-q', 'origin');
  assert.match((await s.check()).blocker, /有 1 个提交还没合并进上游 origin\/staging/);
});

test('fetch 失败：本机旧记录里看着已合入也不放行，写明原因', async () => {
  const s = setup();
  s.put(s.wt.path, 'new.txt', 'new');
  s.push();
  s.on('main', s.mergeTask);
  git(s.repo, 'fetch', '-q', 'origin');
  git(s.repo, 'remote', 'set-url', 'origin', path.join(tmp, 'missing.git'));
  const r = await s.check();
  assert.equal(r.landed, undefined);
  assert.match(r.note, /git fetch 失败/);
  assert.match(r.blocker, /有 1 个提交还没合并进主目录当前分支 staging/);
});

test('远端已经删掉的 main 不拿旧记录当依据，也不影响看别的分支', async () => {
  const s = setup();
  git(s.bare, 'branch', 'master', 'main');
  s.put(s.wt.path, 'new.txt', 'new');
  s.push();
  s.on('main', s.mergeTask);
  git(s.repo, 'fetch', '-q', 'origin');
  git(s.bare, 'symbolic-ref', 'HEAD', 'refs/heads/master');
  git(s.bare, 'branch', '-D', 'main');
  let r = await s.check();
  assert.match(r.blocker, /origin\/master 里也没有[\s\S]*没能刷新 origin\/main，没算进去/);
  git(s.bare, 'branch', '-f', 'master', s.wt.branch);
  r = await s.check();
  assert.equal(r.landed, true);
});

test('提交说明和文件名里的尖括号、换行不会原样进消息（防 @ 和标签注入）', async () => {
  const s = setup();
  s.put(s.wt.path, '<close task="x">.txt', 'x', '<at user_id="all"></at> 说明');
  const { blocker } = await s.check();
  assert.doesNotMatch(blocker, /[<>\n]/);
  assert.match(blocker, /〈at user_id="all"〉/);
});

test('反例：改动随上游的改名搬到了新路径，旧路径两边都没有了 → 仍然报缺，系统合并也不能说已经合过', async () => {
  const s = setup();
  const c = s.put(s.wt.path, 'app.txt', 'a\nb\nc\n任务改的\ne\nf\ng\n', '改第四行');
  s.on('staging', (d) => { git(d, 'mv', 'app.txt', 'main.txt'); git(d, 'commit', '-qm', '改名'); });
  s.pull('staging');
  assert.match(fs.readFileSync(path.join(s.wt.path, 'main.txt'), 'utf8'), /任务改的/);
  const r = await s.check();
  assert.ok(!r.landed && !r.remoteMerged);
  assert.match(r.blocker, new RegExp(short(c)));
});

test('反例：squash 进去之后，任务分支上又撤回（全部或一部分），撤回没进去 → 报缺', async () => {
  const lines = (a, b) => `${a}\n2\n3\n4\n5\n6\n7\n8\n${b}\n`;
  for (const back of [lines('1', '9'), lines('一', '9')]) {
    const s = setup();
    s.on('staging', (d) => s.put(d, 'x.txt', lines('1', '9')));
    s.pull('staging');
    s.put(s.wt.path, 'x.txt', lines('一', '9'), '改一');
    s.put(s.wt.path, 'x.txt', lines('一', '九'), '改九');
    s.push();
    s.on('staging', s.squashTask);
    assert.equal((await s.check()).landed, true);
    const undo = s.put(s.wt.path, 'x.txt', back, '撤回');
    assert.match((await s.check()).blocker || '', new RegExp(`有 1 个提交还没合并进[^：]*：${short(undo)}「撤回」（x\\.txt）`));
  }
});

test('同一个分支分两次 squash，之后同样的文件又被改：两次都认得出来', async () => {
  const s = setup();
  s.put(s.wt.path, 'one.txt', '1\n');
  s.put(s.wt.path, 'two.txt', '2\n');
  s.push();
  s.on('staging', s.squashTask);
  s.put(s.wt.path, 'one.txt', '1\n改\n');
  s.put(s.wt.path, 'two.txt', '2\n改\n');
  s.push();
  s.on('staging', (d) => { for (const f of ['one.txt', 'two.txt']) git(d, 'checkout', `origin/${s.wt.branch}`, '--', f); git(d, 'commit', '-qm', 'squash 2'); });
  s.on('staging', (d) => { s.put(d, 'one.txt', '别的\n'); s.put(d, 'two.txt', '别的\n'); });
  assert.equal((await s.check()).blocker, undefined);
});

test('只差缩进的两种改法不算等价；建了又删掉的临时文件不算缺', async () => {
  const s = setup();
  s.on('staging', (d) => s.put(d, 'a.py', 'if x:\n  y\nz\n'));
  s.pull('staging');
  s.put(s.wt.path, 'a.py', 'if x:\n  y\n  z\n', '缩进两格');
  s.on('staging', (d) => s.put(d, 'a.py', 'if x:\n  y\n      z\n', '缩进六格'));
  assert.match((await s.check()).blocker, /「缩进两格」（a\.py）/);
  const t = setup();
  t.put(t.wt.path, 'tmp.txt', 'x', '临时');
  git(t.wt.path, 'rm', '-q', 'tmp.txt');
  git(t.wt.path, 'commit', '-qm', '删临时');
  const real = t.put(t.wt.path, 'real.txt', 'x', '真的');
  assert.match((await t.check()).blocker, new RegExp(`有 1 个提交还没合并进[^：]*：${short(real)}「真的」`));
});
