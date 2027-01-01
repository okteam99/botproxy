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

test('私聊里的排查：前台输出 <here/> 时把用户原话交给大总管，不另外回复', async () => {
  const { Lobby } = await import('../src/lobby.mjs');
  const sent = [];
  const state = { data: { sessions: {}, tasks: {}, groups: {}, bindings: {} }, save() {} };
  const lobby = new Lobby({ worker: { workspaceRoot: '/tmp' }, router: { tools: [], timeoutSec: 5 } }, state, { running: () => [], queued: () => [] }, { send: async (c, t) => { sent.push(t); } });
  lobby.ask = async () => '<here/>';
  const got = [];
  lobby.onHere = async (chatId, senderId, text) => { got.push([chatId, senderId, text]); };
  await lobby.turn('p1', 'ou_owner', '查下每天的 offer 展示量', { msgId: 'm1' });
  assert.deepEqual(got, [['p1', 'ou_owner', '查下每天的 offer 展示量']]);
  assert.deepEqual(sent, []);
});

test('前台的 <open>：属性值里的大于号不截断；引号没闭合时不打开，但说出来', async () => {
  const { Lobby } = await import('../src/lobby.mjs');
  const sent = [];
  const opened = [];
  const state = { data: { sessions: {}, tasks: {}, groups: {}, bindings: {} }, save() {} };
  const lobby = new Lobby({ worker: { workspaceRoot: '/tmp' }, router: { tools: [], timeoutSec: 5 } }, state, { running: () => [], queued: () => [] }, { send: async (c, t) => { sent.push(t); } });
  lobby.open = async (chat, by, target, { create, need }) => { opened.push([target, create, need]); return '打开了'; };
  const outs = ['<open need="把 A -> B" target="kiln" create="true"/>', "<open need='A > B' target='kiln'/>", '<reply>好</reply><open need="A -> B target="kiln"/>'];
  lobby.ask = async () => outs.shift();
  for (let i = 0; i < 3; i++) await lobby.turn('p1', 'owner', '改一下 kiln', {});
  assert.deepEqual(opened, [['kiln', true, '把 A -> B'], ['kiln', false, 'A > B']]);
  assert.match(sent.at(-1), /^好\n\n没有打开项目：标签的引号没有闭合/);
});
