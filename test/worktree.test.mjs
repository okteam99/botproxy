import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, repoInfo, createWorktree, summarize, removeWorktree } from '../src/worktree.mjs';

function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-wt-')));
  const repo = path.join(dir, 'proj');
  fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'sub', 'a.txt'), '1');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return { dir, repo };
}

test('repoInfo: repo subdir, non-repo', () => {
  const { dir, repo } = makeRepo();
  assert.deepEqual(repoInfo(path.join(repo, 'sub')), { root: repo, rel: 'sub' });
  assert.equal(repoInfo(dir), null);
});

test('two worktrees are isolated from each other and from the main checkout', () => {
  const { dir, repo } = makeRepo();
  fs.writeFileSync(path.join(repo, 'uncommitted.txt'), 'mine'); // 主目录里没提交的改动
  const root = path.join(dir, 'wts');
  const a = createWorktree({ repo, rel: 'sub', worktreeRoot: root, id: 't1' });
  const b = createWorktree({ repo, rel: 'sub', worktreeRoot: root, id: 't2' });
  assert.notEqual(a.path, b.path);
  assert.notEqual(a.branch, b.branch);
  assert.equal(a.branch, 'botproxy/t1');
  assert.equal(path.basename(a.path), 't1');
  // 同名任务号再来一次：分支和目录都加序号，不覆盖
  const a2 = createWorktree({ repo, rel: 'sub', worktreeRoot: root, id: 't1' });
  assert.equal(a2.branch, 'botproxy/t1-2');
  assert.equal(path.basename(a2.path), 't1-2');
  assert.ok(a.runDir.endsWith(path.join('sub')));
  fs.writeFileSync(path.join(a.runDir, 'a.txt'), 'from a');
  git(a.path, 'commit', '-qam', 'a');
  fs.writeFileSync(path.join(b.runDir, 'a.txt'), 'from b');
  assert.equal(fs.readFileSync(path.join(repo, 'sub', 'a.txt'), 'utf8'), '1');
  assert.equal(fs.readFileSync(path.join(repo, 'uncommitted.txt'), 'utf8'), 'mine');
  assert.deepEqual(summarize(a), { commits: 1, dirty: 0, branch: a.branch });
  assert.deepEqual(summarize(b), { commits: 0, dirty: 1, branch: b.branch });
});

test('removeWorktree never discards work', () => {
  const { dir, repo } = makeRepo();
  const root = path.join(dir, 'wts');
  const clean = createWorktree({ repo, rel: '', worktreeRoot: root, id: 't1' });
  assert.deepEqual(removeWorktree(clean), { removed: true, branchDeleted: true, reason: '' });
  assert.ok(!fs.existsSync(clean.path));

  const dirty = createWorktree({ repo, rel: '', worktreeRoot: root, id: 't2' });
  fs.writeFileSync(path.join(dirty.path, 'new.txt'), 'x');
  assert.equal(removeWorktree(dirty).removed, false);
  assert.ok(fs.existsSync(path.join(dirty.path, 'new.txt')));

  const committed = createWorktree({ repo, rel: '', worktreeRoot: root, id: 't3' });
  fs.writeFileSync(path.join(committed.path, 'c.txt'), 'x');
  git(committed.path, 'add', '.');
  git(committed.path, 'commit', '-qm', 'c');
  const r = removeWorktree(committed);
  assert.equal(r.removed, true);
  assert.equal(r.branchDeleted, false);
  assert.ok(git(repo, 'branch', '--list', committed.branch).includes(committed.branch));

  // 重建在原路径（续接已被清理的任务）
  const again = createWorktree({ repo, rel: '', worktreeRoot: root, id: 't4', reusePath: clean.path });
  assert.equal(again.path, clean.path);
  assert.ok(fs.existsSync(again.path));
});
