import test from 'node:test';
import assert from 'node:assert/strict';
import { applyMemory, rulesBlock, scopeLabel } from '../src/memory.mjs';

const mk = () => ({ data: { rules: [], groups: { gA: { name: 'A 报警群' } }, consults: {} }, save() {} });

test('scope="chat" 的规则记到当前群：只在这个群里带给大总管，回话说明记到了本群', () => {
  const state = mk();
  const note = applyMemory(state, '<remember scope="chat">监控这个群的异常报警，发现后先排查，需要修 bug 或做功能时私聊主人</remember>', { chatId: 'gA', by: 'ou_o' });
  assert.match(note, /已记到本群的规范 #1（只在这个群里适用）/);
  assert.equal(state.data.rules[0].scope, 'chat:gA');
  assert.match(rulesBlock(state, null, 'gA'), /#1（本群的规范） 监控这个群的异常报警/);
  assert.equal(rulesBlock(state, '/workspace/x', 'gB'), '');
  assert.equal(rulesBlock(state, '/workspace/x'), '');
});

test('全局、项目、本群的规则一起给；/rules 里标明属于哪个群', () => {
  const state = mk();
  applyMemory(state, '<remember scope="global">回复用中文</remember><remember scope="project">合并前跑测试</remember><remember scope="chat">这个群只报结论</remember>', { dir: '/workspace/x', chatId: 'gA' });
  const block = rulesBlock(state, '/workspace/x', 'gA');
  for (const w of ['回复用中文', '（本项目） 合并前跑测试', '（本群的规范） 这个群只报结论']) assert.ok(block.includes(w), w);
  assert.equal(scopeLabel(state, 'chat:gA', 'gA'), '本群');
  assert.equal(scopeLabel(state, 'chat:gA', 'gB'), '群「A 报警群」');
  assert.equal(scopeLabel(state, '/workspace/x', 'gA'), '项目 x');
});

test('没有会话信息时 scope="chat" 退回全局，不丢', () => {
  const state = mk();
  applyMemory(state, '<remember scope="chat">x</remember>', {});
  assert.equal(state.data.rules[0].scope, 'global');
});
