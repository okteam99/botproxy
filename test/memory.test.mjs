import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyMemory, rulesBlock } from '../src/memory.mjs';
import { git } from '../src/worktree.mjs';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-memory-')));
const root = path.join(tmp, 'ws');
const bound = path.join(root, 'botproxy');
const project = path.join(root, 'sales');
for (const dir of [bound, project]) fs.mkdirSync(dir, { recursive: true });
process.env.BOTPROXY_HOME = path.join(tmp, 'home');
const { DEFAULT_CONFIG, ensureHome } = await import('../src/config.mjs');
const { Workers } = await import('../src/workers.mjs');
const { Router } = await import('../src/router.mjs');
const { Lobby } = await import('../src/lobby.mjs');
ensureHome();

const cfg = structuredClone(DEFAULT_CONFIG);
Object.assign(cfg.worker, { workspaceRoot: root, worktreeRoot: path.join(tmp, 'wt') });
const opts = { workspaceRoot: root, dir: bound, by: 'owner', chatId: 'c' };
const makeState = () => ({ data: { sessions: {}, tasks: {}, bindings: { c: bound }, rules: [] }, save() {} });

test('remember 指定其他项目，按范围去重，回执标明实际项目', () => {
  const state = makeState();
  const tag = `<remember scope="project" project="${project}/">每周报销量</remember>`;
  assert.match(applyMemory(state, tag, opts), /规则 #1.*项目 sales/);
  assert.equal(applyMemory(state, tag, opts), '');
  assert.equal(rulesBlock(state, bound, 'c'), '');
  assert.match(rulesBlock(state, project, 'c'), /每周报销量/);
  applyMemory(state, '<remember scope="project">每周报销量</remember>', opts);
  assert.deepEqual(state.data.rules.map(r => r.scope), [project, bound]);
});

test('项目目标必须是根目录下的现有目录，不能越界、退回全局或误删替换前的规则', () => {
  const state = makeState();
  applyMemory(state, '<remember>原规则</remember>', opts);
  const old = structuredClone(state.data);
  fs.mkdirSync(root + '-elsewhere');
  fs.symlinkSync(tmp, path.join(root, 'link'));
  fs.writeFileSync(path.join(root, 'file'), '');
  for (const dir of ['', root, root + '-elsewhere', root + '/..', root + '/link', root + '/file', root + '/missing', 'sales']) {
    const target = `scope="project" project="${dir}"`;
    assert.match(applyMemory(state, `<forget id="1"/><remember ${target}>替换</remember>`, opts), /没有记/);
    assert.match(applyMemory(state, `<rescope id="1" ${target}/>`, opts), /没有移动/);
    assert.deepEqual(state.data, old);
  }
  assert.match(applyMemory(state, '<remember scope="project">未绑定</remember>', { workspaceRoot: root }), /没有记/);
});

test('rescope 只改 scope，支持指定项目、本群、指定群和全局', () => {
  const state = makeState();
  applyMemory(state, '<remember>按月汇报</remember>', opts);
  const original = { ...state.data.rules[0] };
  const move = attrs => applyMemory(state, `<rescope ${attrs} id="1"/>`, { ...opts, resolveChat: n => n === '月报群' ? 'monthly' : null });
  assert.match(move(`scope="project" project="${project}"`), /#1.*全局.*移到项目 sales/);
  assert.deepEqual(state.data.rules, [{ ...original, scope: project }]);
  assert.match(move('scope="chat"'), /项目 sales.*移到本群/);
  assert.match(move('scope="chat" chat="月报群"'), /本群.*移到群/);
  assert.deepEqual(state.data.rules, [{ ...original, scope: 'chat:monthly' }]);
  for (const bad of ['scope="chat" chat="不存在"', 'scope="wrong"', '']) assert.match(move(bad), /没有移动/);
  assert.equal(state.data.rules[0].scope, 'chat:monthly');
  assert.match(move('scope="global"'), /移到本实例全局/);
  assert.deepEqual(state.data.rules, [original]);
  assert.equal(state.data.ruleSeq, 1);
});

function setup() {
  const state = makeState();
  const sent = [];
  const workers = new Workers(cfg, state, () => {});
  const router = new Router(cfg, state, workers, async (_, text) => { sent.push(text); });
  const turn = async (text, raw, ctx = {}) => {
    let asked;
    router.ask = async (_, input) => { asked = input; return raw; };
    await router.turn('c', `[用户消息]\n${text}`, { owner: true, senderId: 'owner', msgId: 'm', userText: text, ...ctx });
    return asked;
  };
  return { state, sent, workers, turn };
}

test('整理首轮直接挪层级、列编号清单，不执行改写或删除；确认轮才替换', async () => {
  const { state, sent, turn } = setup();
  await turn('记住', `<remember>销量按月报</remember><remember scope="project" project="${project}">每月报销量</remember>`);
  const input = await turn('整理规范', `<reply>1. 合并 #1 和 #2 为「按月报销量」，同意吗？</reply>
    <rescope id="1" scope="project" project="${project}"/><forget id="2"/><remember>不应生效</remember>`);
  assert.match(input, /【整理规范】.*直接用 <rescope.*去重、合并、精简、改写、删除.*编号清单.*确认/);
  assert.ok(input.includes(`#2（${project}）每月报销量`));
  assert.match(sent.at(-1), /#1.*移到项目 sales[\s\S]*1\. 合并/);
  assert.deepEqual(state.data.rules.map(r => [r.scope, r.text]), [[project, '销量按月报'], [project, '每月报销量']]);
  await turn('1 同意', `<forget id="1"/><forget id="2"/><remember scope="project" project="${project}">按月报销量</remember>`);
  assert.deepEqual(state.data.rules.map(r => [r.scope, r.text]), [[project, '按月报销量']]);
  await turn('把 #3 移到本群', '<rescope id="3" scope="chat"/>');
  assert.match(sent.at(-1), /#3.*移到本群/);
  assert.doesNotMatch(sent.at(-1), /<rescope/);
});

test('超过 20 条才自动提醒，避开话题、非本人轮次和连续重复提醒', async () => {
  const { state, turn } = setup();
  const add = n => applyMemory(state, Array.from({ length: n }, (_, i) => `<remember>规则${state.data.rules.length + i}</remember>`).join(''), opts);
  add(20);
  assert.doesNotMatch(await turn('你好', '<silent/>'), /【整理规范】/);
  add(1);
  const tag = '<rescope id="1" scope="chat"/>';
  for (const ctx of [{ guest: true }, { kind: 'lookup' }, { relay: true }]) {
    assert.doesNotMatch(await turn('整理规范', tag, ctx), /【整理规范】/);
    assert.equal(state.data.rules[0].scope, 'global');
  }
  assert.doesNotMatch(await turn('继续', '<silent/>', { kind: 'thread' }), /【整理规范】/);
  assert.match(await turn('你好', tag), /【整理规范】.*21 条/);
  assert.equal(state.data.rules[0].scope, 'chat:c');
  add(9);
  assert.doesNotMatch(await turn('你好', '<silent/>'), /【整理规范】/);
  add(1);
  assert.match(await turn('你好', '<silent/>'), /【整理规范】/);
  assert.match(await turn('整理规范', '<silent/>'), /【整理规范】/);
});

test('自动提醒不泄露别群规则，也不吞掉 owner 本轮单独交代的新规则', async () => {
  const { state, turn } = setup();
  state.data.rules = Array.from({ length: 21 }, (_, i) => ({ id: i + 1, scope: 'chat:other', text: '别群要求' + i }));
  const input = await turn('以后说中文', '<remember>说中文</remember>');
  assert.match(input, /【整理规范】/);
  assert.doesNotMatch(input, /别群要求/);
  assert.equal(state.data.rules.at(-1).text, '说中文');
  assert.equal(state.data.rules.at(-1).id, 22);
});

test('引用或演示记忆标签不执行，提案中的标签不能被解析成操作', async () => {
  const { turn, state } = setup();
  await turn('记住', '<remember>原文</remember>');
  await turn('怎么用', '<reply>例如 <rescope id="1" scope="chat"/> 或 <forget id="1"/></reply>');
  await turn('记住用法', '<remember>例如 <forget id="1"/></remember>');
  assert.equal(state.data.rules[0].text, '原文');
  assert.equal(state.data.rules[0].scope, 'global');
});

test('私聊记到指定项目，整理首轮只返回迁移回执', async () => {
  const { state, workers } = setup();
  const sent = [];
  const lobby = new Lobby(cfg, state, workers, { send: async (_, text) => sent.push(text) });
  lobby.ask = async () => `<remember scope="project" project="${project}">每周例会</remember>`;
  await lobby.turn('p', 'owner', '记住');
  assert.equal(state.data.rules[0].scope, project);
  lobby.ask = async () => '<rescope scope="global" id="1"/>';
  await lobby.turn('p', 'owner', '整理规范');
  assert.match(sent.at(-1), /项目 sales.*移到本实例全局/);
  lobby.resolveChat = name => name === '例会群' ? 'meetings' : null;
  lobby.ask = async () => '<rescope id="1" scope="chat" chat="例会群"/>';
  await lobby.turn('p', 'owner', '改成只在例会群适用');
  assert.equal(state.data.rules[0].scope, 'chat:meetings');
  assert.doesNotMatch(sent.join(''), /<remember|<rescope/);
});

test('task、worktree、lookup 和 run 都使用实际项目，保留全局和本群规则', async () => {
  const { state, workers } = setup();
  git(project, 'init', '-q', '-b', 'main');
  git(project, '-c', 'user.name=test', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'init');
  applyMemory(state, `<remember>实例规则</remember><remember scope="chat">群规则</remember>
    <remember scope="project">绑定规则</remember><remember scope="project" project="${project}">销售规则</remember>`, opts);
  let child;
  workers.launch = opts => { child = opts; };
  for (const kind of ['read', 'write', 'lookup', 'run']) {
    const spec = { chatId: 'c', cwd: project, prompt: '汇总' };
    if (kind === 'read' || kind === 'write') workers.start({ ...spec, slug: kind, mode: kind });
    else workers.startLookup({ ...spec, kind, id: kind });
    const current = child;
    current.onData('{"type":"result","result":"完成"}\n');
    if (kind === 'write') {
      assert.notEqual(current.cwd, project);
      workers.startLookup({ ...spec, id: 'inside', cwd: current.cwd });
      child.onData('{"type":"result","result":"完成"}\n');
      await child.finish(0);
      assert.match(child.input, /销售规则/);
      assert.doesNotMatch(child.input, /绑定规则/);
    }
    await current.finish(0);
    assert.match(current.input, /实例规则[\s\S]*群规则[\s\S]*销售规则/);
    assert.doesNotMatch(current.input, /绑定规则/);
  }
});

test('指令和规则正文里引用的记忆标签不算数，规则原文完整记下', () => {
  const state = { data: {}, save() {} };
  applyMemory(state, '<task slug="a">加上 <remember scope="global">示例</remember> 和 <forget id="1"/></task><remember scope="global">指令里写 `</remember>` 要放进反引号</remember>', {});
  assert.deepEqual(state.data.rules.map((r) => r.text), ['指令里写 `</remember>` 要放进反引号']);
});
