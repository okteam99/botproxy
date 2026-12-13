import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGitUrl } from '../src/lobby.mjs';

test('parseGitUrl', () => {
  assert.deepEqual(parseGitUrl('https://github.com/Foo/bar'), { url: 'https://github.com/Foo/bar.git', name: 'bar', slug: 'github.com/foo/bar' });
  assert.equal(parseGitUrl('github.com/foo/bar.git/').slug, 'github.com/foo/bar');
  assert.deepEqual(parseGitUrl('git@github.com:foo/bar.git'), { url: 'git@github.com:foo/bar.git', name: 'bar', slug: 'github.com/foo/bar' });
  assert.equal(parseGitUrl('https://github.com/foo/bar').slug, parseGitUrl('git@github.com:foo/bar.git').slug);
  for (const bad of ['/workspace/kiln', 'kiln', '--upload-pack=x', 'https://evil.example/a/b', 'https://github.com/foo']) {
    assert.equal(parseGitUrl(bad), null, bad);
  }
});
