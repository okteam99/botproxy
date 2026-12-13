import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRouterOutput, chunkText, slugify } from '../src/parse.mjs';

test('plain text is a reply', () => {
  assert.deepEqual(parseRouterOutput('你好'), { reply: '你好', tasks: [], lookups: [], cancels: [], decisions: [], bind: undefined, waits: [], closes: [] });
});

test('reply + task + cancel', () => {
  const r = parseRouterOutput(`<reply>好的</reply>
<task cwd="/workspace/a" engine="codex" title="查 bug">看看 x.rs
为什么失败</task>
<task resume="t2" title="继续">再跑一次</task>
<cancel id="t1"/>`);
  assert.equal(r.reply, '好的');
  assert.equal(r.tasks.length, 2);
  assert.deepEqual(r.tasks[0], { prompt: '看看 x.rs\n为什么失败', cwd: '/workspace/a', engine: 'codex', title: '查 bug', resume: '', slug: '', mode: 'write' });
  assert.equal(r.tasks[1].resume, 't2');
  assert.deepEqual(r.cancels, ['t1']);
});

test('text outside tags is dropped once a tag is present', () => {
  assert.equal(parseRouterOutput('想一想…<reply>答</reply>').reply, '答');
});

test('chunkText splits on newlines and keeps everything', () => {
  const text = Array.from({ length: 50 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
  const parts = chunkText(text, 500);
  assert.ok(parts.every((p) => p.length <= 500));
  assert.equal(parts.join('\n'), text);
});

test('allow / deny decisions', () => {
  const r = parseRouterOutput('<allow req="r1"/><deny req="r2">不要推送</deny><deny req="r3"/>');
  assert.deepEqual(r.decisions, [
    { req: 'r1', allow: true, message: '', notify: '' },
    { req: 'r2', allow: false, message: '不要推送' },
    { req: 'r3', allow: false, message: '' },
  ]);
  assert.equal(r.reply, '');
});

test('bind / unbind / mode', () => {
  assert.equal(parseRouterOutput('<bind cwd="/workspace/kiln"/>').bind, '/workspace/kiln');
  assert.equal(parseRouterOutput('<unbind/>').bind, '');
  assert.equal(parseRouterOutput('<task mode="read" title="x">看</task>').tasks[0].mode, 'read');
});

test('allow with notify', () => {
  const r = parseRouterOutput('<allow req="r4" notify="t2 要全局安装 pnpm"/>');
  assert.deepEqual(r.decisions, [{ req: 'r4', allow: true, message: '', notify: 't2 要全局安装 pnpm' }]);
});

test('slug', () => {
  assert.equal(parseRouterOutput('<task slug="Upgrade SuperCLI!" title="x">做</task>').tasks[0].slug, 'upgrade-supercli');
  assert.equal(slugify('升级'), '');
  assert.equal(slugify('a'.repeat(40) + '-b').length, 32);
});

test('silent means no reply', () => {
  assert.equal(parseRouterOutput('<silent/>').reply, '');
  assert.equal(parseRouterOutput('没什么新进展 <silent/>').reply, '');
});

test('waiting', () => {
  assert.deepEqual(parseRouterOutput('<reply>改完了</reply><waiting task="fix-login">是否合并分支</waiting>').waits, [{ task: 'fix-login', what: '是否合并分支' }]);
});

test('lastQuestion', async () => {
  const { lastQuestion } = await import('../src/router.mjs');
  assert.equal(lastQuestion('改好了。提交在分支 x 上。'), '');
  assert.equal(lastQuestion('改好了。要不要合并进主目录？'), '要不要合并进主目录？');
  assert.match(lastQuestion('改好了。\n两个问题：\n1. 要不要合并进主目录？\n2. WSL 那种情况要不要一并处理？'), /合并进主目录？.*WSL 那种情况要不要一并处理？/);
  assert.equal(lastQuestion('为什么会错？因为写成了减法。' + '后面还有很多说明。'.repeat(5)), '');
});

test('只有图片、副 owner、记忆、解散这类标签时，不把原文当回复', () => {
  for (const s of ['<image path="/tmp/a.png"/>', '<deputy action="add" name="小王"/>', '<remember scope="global">以后都用中文</remember>', '<forget id="3"/>', '<disband/>']) {
    assert.equal(parseRouterOutput(s).reply, '', s);
  }
  assert.equal(parseRouterOutput('没有标签的话').reply, '没有标签的话');
});
