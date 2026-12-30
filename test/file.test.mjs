// 把本机文件和图片直接发给用户：<file path="…"/>、<image path="…"/> 从解析、路由到上传发送。SDK 全部是假的，不连飞书。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.BOTPROXY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-test-'));
const { Router, routerPrompt } = await import('../src/router.mjs');
const { parseRouterOutput, replyStreamer } = await import('../src/parse.mjs');
const { feishuTransport, consoleTransport, fileKind, MAX_FILE_BYTES } = await import('../src/transports.mjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-file-'));
const make = (name, body = 'data') => { const f = path.join(dir, name); fs.writeFileSync(f, body); return f; };
/** 指定大小的稀疏文件，不真的占磁盘。 */
const sized = (name, bytes) => { const f = make(name, ''); fs.truncateSync(f, bytes); return f; };

const cfg = { router: { tools: [], ackAfterSec: 999 }, worker: { workspaceRoot: '/nonexistent-root', defaultEngine: 'claude' }, feishu: { appId: 'a', appSecret: 's', domain: 'feishu', allowedOpenIds: ['owner'] } };

/** 假的 SDK：记下每次调用；upload / reply / create 可以换成抛错或返回别的；reading(流) 在上传读取之前执行，用来制造读取中的意外。 */
function fakeLark({ upload, reply, create, reading } = {}) {
  const calls = [];
  let n = 0;
  const ok = () => ({ code: 0, data: { message_id: `om${++n}` } });
  class Client {
    constructor() {
      this.im = { v1: {
        image: { create: async ({ data }) => {
          await reading?.(data.image);
          let bytes = 0;
          for await (const c of data.image) bytes += c.length;
          calls.push({ api: 'image', type: data.image_type, bytes });
          return { image_key: 'img_1' };
        } },
        file: { create: async ({ data }) => {
          await reading?.(data.file);
          let bytes = 0;
          for await (const c of data.file) bytes += c.length;
          calls.push({ api: 'upload', type: data.file_type, name: data.file_name, bytes });
          return upload ? upload(data) : { file_key: `file_${data.file_name}` };
        } },
        message: {
          reply: async (req) => { calls.push({ api: 'reply', to: req.path.message_id, thread: req.data.reply_in_thread, type: req.data.msg_type, content: JSON.parse(req.data.content) }); return reply ? reply(req) : ok(); },
          create: async (req) => { calls.push({ api: 'create', to: req.data.receive_id, type: req.data.msg_type, content: JSON.parse(req.data.content) }); return create ? create(req) : ok(); },
        },
      } };
    }
  }
  return { lark: { Client, Domain: { Feishu: 0, Lark: 1 } }, calls };
}
const apiError = (msg) => Object.assign(new Error('Request failed with status code 400'), { response: { data: { code: 1, msg } } });

/** router + 真的飞书通道（SDK 是假的）：从 router 的输出一直走到 SDK 调用。 */
async function setup(raw, { tasks = {}, stream = false, ...fake } = {}) {
  const { lark, calls } = fakeLark(fake);
  const transport = await feishuTransport(cfg, lark);
  const state = { data: { sessions: {}, tasks, bindings: {}, anchors: {}, inbox: [], pendingStarts: [] }, save() {} };
  const workers = { recent: () => [], pendingApprovals: () => [], decide: () => null, cancel: () => false, markAsked() {} };
  const router = new Router(cfg, state, workers, async (chatId, text, opts) => (await transport.send(chatId, text, opts)).id);
  router.ask = async (chatId, input, { onText } = {}) => { if (stream) onText(raw); return raw; };
  router.sendImage = (...a) => transport.sendImage(...a);
  router.sendFile = (...a) => transport.sendFile(...a);
  const say = (ctx = {}) => router.enqueue('c1', '[用户消息]\n发我', { msgId: 'u1', senderId: 'owner', owner: true, ...ctx });
  // 发出去的消息，简写成 [发到哪, 类型, 内容]
  const where = (c) => (c.api === 'create' ? '主聊天流' : `${c.thread ? '话题' : '引用'} ${c.to}`);
  const msgs = () => calls.filter((c) => c.api === 'reply' || c.api === 'create').map((c) => [where(c), c.type, c.content.text ?? c.content.file_key ?? c.content.image_key]);
  const uploads = () => calls.filter((c) => c.api === 'upload');
  return { router, calls, say, msgs, uploads };
}
const topicTasks = () => ({ t1: { id: 't1', title: '任务', anchor: 'a1', chatId: 'c1', owner: 'owner' } });

// ---------- 解析 ----------
test('只有 <file> 标签时，不把原文当回复；和 reply 混排只留 reply 的文字', () => {
  for (const s of ['<file path="/tmp/a.csv"/>', '<file path="/tmp/a.csv"></file>', '<file path="/tmp/a.csv"/>\n<file path="/tmp/b.pdf"/>', '<image path="/tmp/a.png"/><file path="/tmp/a.csv"/>']) {
    assert.deepEqual(parseRouterOutput(s).replies, [], s);
  }
  assert.deepEqual(parseRouterOutput('<file path="/tmp/a.csv"/><reply>表格在这</reply><image path="/tmp/a.png"/>').replies, ['表格在这']);
});

test('没有 path 的 <file> 是普通文字里的占位，整段回复不能因此丢掉', () => {
  assert.equal(parseRouterOutput('执行 cat <file> 就能看').reply, '执行 cat <file> 就能看');
});

test('流式解析：<file> 夹在回复之间，不影响回复提前发', () => {
  const s = replyStreamer();
  const out = [];
  for (const c of '<reply>一</reply><file path="/tmp/a.csv"/><reply>二</reply>') out.push(...s.push(c));
  assert.deepEqual(out, ['一', '二']);
});

test('写给子代理的指令里出现的 <file> 不算数', async () => {
  const f = make('inner.csv');
  const { say, uploads } = await setup(`<check>要不要 <file path="${f}"/></check><lookup cwd="/x">输出 <file path="${f}"/></lookup><silent/>`);
  await say({ kind: 'approval' }); // 这种轮次不派查询，只看标签有没有被误认
  assert.equal(uploads().length, 0);
});

test('系统提示：标签清单里有 <file>，「图片和文件」一段说明了什么时候用', () => {
  for (const tools of [[], ['Read']]) {
    const p = routerPrompt({ ...cfg, router: { tools } });
    assert.match(p.split('\n规则：')[0], /^<file path="[^"]+"\/>$/m);
    const line = p.split('\n').find((l) => l.startsWith('- 图片和文件：'));
    assert.match(line, /<file path="文件的绝对路径"\/>[\s\S]*导出、CSV、补丁[\s\S]*优先用它[\s\S]*手工上传/);
  }
});

// ---------- 类型映射 ----------
test('扩展名 → file_type / msg_type，大小写不敏感', () => {
  const want = {
    'a.pdf': ['pdf', 'file'], 'a.doc': ['doc', 'file'], 'a.docx': ['doc', 'file'], 'a.xls': ['xls', 'file'], 'a.xlsx': ['xls', 'file'],
    'a.ppt': ['ppt', 'file'], 'a.pptx': ['ppt', 'file'], 'a.mp4': ['mp4', 'media'], 'a.opus': ['opus', 'audio'],
    'a.csv': ['stream', 'file'], 'a.patch': ['stream', 'file'], 'a.tar.gz': ['stream', 'file'], Makefile: ['stream', 'file'], '.pdf': ['stream', 'file'], 'a.constructor': ['stream', 'file'],
    'A.PDF': ['pdf', 'file'], 'A.DocX': ['doc', 'file'], 'A.MP4': ['mp4', 'media'], 'A.OPUS': ['opus', 'audio'],
  };
  for (const [name, [fileType, msgType]] of Object.entries(want)) assert.deepEqual(fileKind(`/x.d/${name}`), { fileType, msgType }, name);
});

test('上传和发送用的参数：文件名带扩展名，msg_type 和 file_type 对得上', async () => {
  for (const [name, fileType, msgType] of [['报表.csv', 'stream', 'file'], ['r.PDF', 'pdf', 'file'], ['v.mp4', 'mp4', 'media'], ['s.opus', 'opus', 'audio']]) {
    const { lark, calls } = fakeLark();
    const r = await (await feishuTransport(cfg, lark)).sendFile('c1', make(name, '12345'));
    assert.equal(r.id, 'om1');
    assert.deepEqual(calls, [{ api: 'upload', type: fileType, name, bytes: 5 }, { api: 'create', to: 'c1', type: msgType, content: { file_key: `file_${name}` } }]);
  }
});

// ---------- 发到哪里、什么顺序 ----------
test('主聊天流：回复引用原消息，文件和图片按写的先后跟在后面', async () => {
  const [a, b] = [make('a.csv'), make('b.pdf')];
  const png = make('p.png');
  const { say, msgs } = await setup(`<file path="${a}"/><reply>给你</reply><image path="${png}"/><file path="${b}"/>`);
  await say();
  assert.deepEqual(msgs(), [['引用 u1', 'text', '给你'], ['主聊天流', 'file', 'file_a.csv'], ['主聊天流', 'image', 'img_1'], ['主聊天流', 'file', 'file_b.pdf']]);
});

test('只有文件没有文字：第一个文件引用原消息，没发出去时由说明来引用', async () => {
  const [a, b] = [make('a.csv'), make('b.csv')];
  const ok = await setup(`<file path="${a}"/><file path="${b}"/>`);
  await ok.say();
  assert.deepEqual(ok.msgs(), [['引用 u1', 'file', 'file_a.csv'], ['主聊天流', 'file', 'file_b.csv']]);
  const bad = await setup(`<file path="${dir}/none.csv"/>`);
  await bad.say();
  assert.deepEqual(bad.msgs(), [['引用 u1', 'text', `文件没发出去（${dir}/none.csv）：文件不存在`]]);
});

test('任务话题里：文件和没发出去的说明都在那个话题，排在回复后面', async () => {
  const f = make('a.csv');
  const raw = `<reply>给你</reply><file path="${f}"/><file path="${dir}/none.csv"/>`;
  const want = [['话题 a1', 'text', '给你'], ['话题 a1', 'file', 'file_a.csv'], ['话题 a1', 'text', `文件没发出去（${dir}/none.csv）：文件不存在`]];
  for (const stream of [false, true]) {
    const { say, msgs } = await setup(raw, { tasks: topicTasks(), stream });
    await say({ taskId: 't1', kind: 'thread' });
    assert.deepEqual(msgs(), want, `stream=${stream}`);
  }
  // 在话题里发起的查询，结果回来的那一轮也在话题里
  const back = await setup(raw, { tasks: topicTasks() });
  await back.say({ taskId: 't1', kind: 'lookup', from: 'thread' });
  assert.deepEqual(back.msgs(), want);
});

test('不属于任务的话题、通知下开的话题：文件和说明都回在那个话题里', async () => {
  const f = make('a.csv');
  const raw = `<file path="${f}"/><file path="${dir}/none.csv"/>`;
  const want = (id) => [[`话题 ${id}`, 'file', 'file_a.csv'], [`话题 ${id}`, 'text', `文件没发出去（${dir}/none.csv）：文件不存在`]];
  const plain = await setup(raw);
  await plain.say({ replyTo: 'root1' });
  assert.deepEqual(plain.msgs(), want('root1'));
  const notice = await setup(raw, { tasks: topicTasks() });
  await notice.say({ taskId: 't1', kind: 'notice', userMsgId: 'u1', userInThread: true });
  assert.deepEqual(notice.msgs(), want('u1'));
  // 提问人在话题里：第一个文件就没发出去，说明也不能跑到主聊天流
  const guest = await setup(`<file path="${dir}/none.csv"/>`);
  await guest.say({ guest: true, owner: false, userInThread: true });
  assert.deepEqual(guest.msgs(), [['话题 u1', 'text', `文件没发出去（${dir}/none.csv）：文件不存在`]]);
});

test('任务结束的一轮：和图片一样发在主聊天流，跟在通知后面', async () => {
  const f = make('a.csv');
  const { router, msgs } = await setup(`<reply>导出好了</reply><file path="${f}"/>`, { tasks: topicTasks() });
  await router.enqueue('c1', '[任务结束 id=t1]', { taskId: 't1', kind: 'done' });
  const got = msgs();
  assert.deepEqual(got.map((m) => m.slice(0, 2)), [['主聊天流', 'text'], ['主聊天流', 'file'], ['话题 a1', 'text']]);
  assert.match(got[0][2], /导出好了/);
});

// ---------- 上传前拒绝 ----------
test('不存在、目录、非普通文件、空文件、超过 30MB：不上传，说明原因并带上文件名', async () => {
  fs.mkdirSync(path.join(dir, 'folder.csv'));
  const cases = [
    [path.join(dir, 'missing.csv'), /missing\.csv.*不存在/],
    [path.join(make('plain.txt'), 'child.csv'), /child\.csv.*不存在/],
    [path.join(dir, 'folder.csv'), /folder\.csv.*不是普通文件/],
    ['/dev/null', /\/dev\/null.*不是普通文件/],
    [make('empty.csv', ''), /empty\.csv.*空文件/],
    [sized('big.bin', MAX_FILE_BYTES + 1), /big\.bin.*超过 30MB.*31457281/],
  ];
  for (const [f, why] of cases) {
    const { say, msgs, uploads } = await setup(`<file path="${f}"/>`);
    await say();
    assert.equal(uploads().length, 0, f);
    assert.equal(msgs().length, 1, f);
    assert.match(msgs()[0][2], why);
  }
});

test('恰好 30MB 允许', async () => {
  assert.equal(MAX_FILE_BYTES, 31_457_280);
  const { say, msgs, uploads } = await setup(`<file path="${sized('edge.bin', MAX_FILE_BYTES)}"/>`);
  await say();
  assert.equal(uploads()[0].bytes, 31_457_280);
  assert.deepEqual(msgs(), [['引用 u1', 'file', 'file_edge.bin']]);
});

test('图片不存在、是目录、非普通文件、空文件：不上传，说明原因并带上文件名，后面的标签照常', async () => {
  fs.mkdirSync(path.join(dir, 'folder.png'));
  const [good, csv] = [make('good.png'), make('after.csv')];
  for (const [f, why] of [
    [path.join(dir, 'missing.png'), '文件不存在'],
    [path.join(make('plain2.txt'), 'child.png'), '文件不存在'],
    [path.join(dir, 'folder.png'), '这是一个目录，不是普通文件'],
    ['/dev/null', '这不是普通文件'],
    [make('empty.png', ''), '这是空文件，飞书不接收'],
  ]) {
    const { say, msgs, calls } = await setup(`<reply>给你</reply><image path="${f}"/><image path="${good}"/><file path="${csv}"/>`);
    await say();
    assert.equal(calls.filter((c) => c.api === 'image').length, 1, f);
    assert.deepEqual(msgs(), [['引用 u1', 'text', '给你'], ['主聊天流', 'text', `图片没发出去（${f}）：${why}`], ['主聊天流', 'image', 'img_1'], ['主聊天流', 'file', 'file_after.csv']]);
  }
});

test('图片的发送位置不变：只有图片时引用原消息；任务话题里的图片和没发出去的说明都在主聊天流', async () => {
  const png = make('p.png');
  const raw = `<image path="${png}"/><image path="${dir}/none.png"/>`;
  const failed = `图片没发出去（${dir}/none.png）：文件不存在`;
  const main = await setup(raw);
  await main.say();
  assert.deepEqual(main.msgs(), [['引用 u1', 'image', 'img_1'], ['主聊天流', 'text', failed]]);
  const topic = await setup(raw, { tasks: topicTasks() });
  await topic.say({ taskId: 't1', kind: 'thread' });
  assert.deepEqual(topic.msgs(), [['主聊天流', 'image', 'img_1'], ['主聊天流', 'text', failed]]);
});

// ---------- 读取过程中的意外 ----------
const never = new Promise(() => {});
const eio = () => Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
const BIG = 200_000; // 超过一次读取的量，保证「读到一半」

test('图片和文件读到一半出错：不崩溃、有提示、不影响其他标签；SDK 不监听流、一直不返回也一样', async () => {
  const [png, csv] = [make('half.png', 'x'.repeat(BIG)), make('half.csv', 'x'.repeat(BIG))];
  const [png2, csv2] = [make('fine.png'), make('fine.csv')];
  const failMidway = async (stream) => { for await (const c of stream.iterator({ destroyOnReturn: false })) { if (c.length) break; } stream.destroy(eio()); };
  const modes = {
    'SDK 自己也报错': failMidway,
    'SDK 不监听流也不返回': async (stream) => { stream.destroy(eio()); await never; },
  };
  for (const [name, fail] of Object.entries(modes)) {
    const reading = (stream) => (/half/.test(stream.path) ? fail(stream) : undefined);
    const { say, msgs, calls } = await setup(`<reply>都在这</reply><image path="${png}"/><image path="${png2}"/><file path="${csv}"/><file path="${csv2}"/>`, { reading });
    await say();
    assert.deepEqual(msgs().map((m) => m[2]), ['都在这', `图片没发出去（${png}）：上传失败：读取图片时出错（EIO）`, 'img_1', `文件没发出去（${csv}）：上传失败：读取文件时出错（EIO）`, 'file_fine.csv'], name);
    assert.deepEqual(calls.filter((c) => ['image', 'upload'].includes(c.api)).map((c) => c.bytes), [4, 4], name);
  }
});

test('检查通过后文件被删或被追加：照检查时的内容发完；被截短：当成读取出错，不会一直等', async () => {
  for (const [tag, ext, key] of [['image', 'png', 'img_1'], ['file', 'csv', 'file_gone.csv']]) {
    for (const change of [(f) => fs.unlinkSync(f), (f) => fs.appendFileSync(f, 'more')]) {
      const f = make(`gone.${ext}`, 'x'.repeat(BIG));
      const { say, msgs, calls } = await setup(`<${tag} path="${f}"/>`, { reading: () => change(f) });
      await say();
      assert.deepEqual(msgs().map((m) => m[2]), [key]);
      assert.equal(calls[0].bytes, BIG);
    }
    const f = make(`cut.${ext}`, 'x'.repeat(BIG));
    // 真的 SDK 这时会一直等飞书回应：声明的长度没发够
    const { say, msgs } = await setup(`<${tag} path="${f}"/>`, { reading: async (stream) => { fs.truncateSync(f, 10); stream.resume(); await never; } });
    await say();
    assert.equal(msgs().length, 1);
    assert.match(msgs()[0][2], new RegExp(`cut\\.${ext}.*变短了`));
  }
});

test('交给 SDK 的流带着路径和读取范围：上传表单里的文件名和长度靠它们', async () => {
  const seen = [];
  const [png, csv] = [make('meta.png', '12345'), make('meta.csv', '123')];
  const { say } = await setup(`<image path="${png}"/><file path="${csv}"/>`, { reading: (s) => { seen.push([s.path, s.start, s.end]); } });
  await say();
  assert.deepEqual(seen, [[png, 0, 4], [csv, 0, 2]]);
});

// ---------- 上传、发送失败 ----------
test('上传失败：说明原因；缺权限时点名要开的权限；没返回编号也算失败', async () => {
  const f = make('a.csv');
  for (const [upload, why] of [
    [() => { throw apiError('file type invalid'); }, /a\.csv.*上传失败：file type invalid/],
    [() => { throw new Error('socket hang up'); }, /a\.csv.*socket hang up/],
    [() => { throw apiError('Access denied. One of the following scopes is required: [im:resource]'); }, /a\.csv.*缺少上传文件的权限（im:resource）/],
    [() => null, /a\.csv.*没有返回文件编号/],
  ]) {
    const { say, msgs } = await setup(`<file path="${f}"/>`, { upload });
    await say();
    assert.equal(msgs().length, 1);
    assert.equal(msgs()[0][1], 'text');
    assert.match(msgs()[0][2], why);
  }
});

test('图片上传失败：说明原因；缺权限时点名要开的权限', async () => {
  const f = make('up.png');
  for (const [reading, why] of [
    [() => { throw apiError('image invalid'); }, /up\.png.*上传失败：image invalid/],
    [() => { throw apiError('Access denied. One of the following scopes is required: [im:resource]'); }, /up\.png.*缺少上传图片的权限（im:resource）/],
  ]) {
    const { say, msgs } = await setup(`<image path="${f}"/>`, { reading });
    await say();
    assert.equal(msgs().length, 1);
    assert.match(msgs()[0][2], why);
  }
});

test('发送失败：在同一个位置说明原因，不能静默丢掉', async () => {
  const f = make('v.mp4');
  const onlyText = (req) => { if (req.data.msg_type !== 'text') throw apiError('type does not match'); return { data: { message_id: 'ok' } }; };
  const { say, msgs } = await setup(`<file path="${f}"/>`, { tasks: topicTasks(), reply: onlyText, create: onlyText });
  await say({ taskId: 't1', kind: 'thread' });
  // 话题里发不进去时照图片的做法退回主聊天流再试一次，仍不行才说明
  assert.deepEqual(msgs(), [['话题 a1', 'media', 'file_v.mp4'], ['主聊天流', 'media', 'file_v.mp4'], ['话题 a1', 'text', `文件没发出去（${f}）：发送失败：type does not match`]]);
  // 接口没抛错、但返回了错误码
  const soft = await setup(`<file path="${f}"/>`, { create: (req) => (req.data.msg_type === 'text' ? { data: { message_id: 'ok' } } : { code: 230002, msg: 'bot not in chat' }) });
  await soft.say({ msgId: undefined });
  assert.match(soft.msgs().at(-1)[2], /v\.mp4.*发送失败：bot not in chat/);
});

test('话题锚点被撤回：文件退回主聊天流发出，不算失败', async () => {
  const f = make('a.csv');
  const { say, msgs } = await setup(`<file path="${f}"/>`, { tasks: topicTasks(), reply: () => { throw apiError('message withdrawn'); } });
  await say({ taskId: 't1', kind: 'thread' });
  assert.deepEqual(msgs(), [['话题 a1', 'file', 'file_a.csv'], ['主聊天流', 'file', 'file_a.csv']]);
});

test('一个失败不影响其他标签：后面的文件、图片、回复照常', async () => {
  const [bad, good, png] = [make('bad.csv'), make('good.csv'), make('p.png')];
  const { say, msgs } = await setup(`<reply>都在这</reply><file path="${dir}/none.csv"/><file path="${bad}"/><image path="${png}"/><file path="${good}"/>`,
    { upload: (d) => { if (d.file_name === 'bad.csv') throw new Error('boom'); return { file_key: `file_${d.file_name}` }; } });
  await say();
  assert.deepEqual(msgs().map((m) => m[2]), ['都在这', `文件没发出去（${dir}/none.csv）：文件不存在`, `文件没发出去（${bad}）：上传失败：boom`, 'img_1', 'file_good.csv']);
});

test('当前通道不支持发文件时说一声', async () => {
  const { router, say, msgs } = await setup('<file path="/tmp/a.csv"/>');
  router.sendFile = null;
  await say();
  assert.match(msgs()[0][2], /a\.csv.*不支持发文件/);
});

test('控制台通道也能发文件', async () => {
  const lines = [];
  const orig = console.log;
  console.log = (s) => lines.push(String(s));
  try { await consoleTransport().sendFile('c1', '/x.csv', { replyTo: 'm1' }); } finally { console.log = orig; }
  assert.match(lines[0], /\[c1 ↳话题 m1\] 〔文件：\/x\.csv〕/);
});

test('误报只记到触发检查的任务话题，流式不提前 @，不阻挡随后真正的卡住提醒', async () => {
  const tasks = topicTasks();
  const task = Object.assign(tasks.t1, { status: 'running', startedAt: Date.now() - 20 * 60_000 });
  const { router, msgs } = await setup('', { tasks });
  const outputs = ['<check>规则允许</check><note>观察员提示合并越权，已核对属于授权范围。</note>', '<reply>任务已卡住，要取消或调整吗？</reply>'];
  const inputs = [];
  router.ask = async (chatId, input, { onText }) => {
    inputs.push(input);
    const raw = outputs.shift();
    for (const c of raw) onText(c);
    return raw;
  };
  router.runSmall = async () => '<alert>疑似越权合并</alert>';
  await router.progress(task, { entries: ['做：Bash git merge feature'], stepCount: 3, idleMin: 0 });
  assert.deepEqual(msgs(), [['话题 a1', 'text', '观察员提示合并越权，已核对属于授权范围。']]);
  router.runSmall = async () => '<alert>长时间没有进展</alert>';
  await router.progress(task, { entries: [], stepCount: 3, idleMin: 20 });
  assert.match(inputs[1], /任务可能有问题.*[\s\S]*20 分钟没有动静/);
  assert.deepEqual(msgs().slice(1), [
    ['主聊天流', 'text', '<at user_id="owner"></at> 【t1 任务】\n任务已卡住，要取消或调整吗？'],
    ['话题 a1', 'text', '任务已卡住，要取消或调整吗？'],
  ]);
});

test('误报话题缺失或已撤回都不回退到主聊天流，其他轮次不能用 note，内嵌 reply 不提前发', async () => {
  const raw = '<note>观察员提示 <reply>越权</reply>，已核实。</note>';
  const ctx = { kind: 'alert', taskId: 't1' };
  assert.deepEqual(parseRouterOutput(raw).replies, []);
  const tasks = topicTasks();
  const s = await setup(raw, { tasks, stream: true, reply: () => { throw apiError('话题已撤回'); } });
  await s.say(ctx);
  assert.deepEqual(s.msgs(), [['话题 a1', 'text', '观察员提示 <reply>越权</reply>，已核实。']]);
  await s.say({ kind: 'done', taskId: 't1' });
  delete tasks.t1.anchor;
  await s.say(ctx);
  assert.equal(s.calls.length, 1);
});

test('任务指令中引用 note 保持原文，和顶层 reply 混用时只处理真正的回复', async () => {
  const note = '<note>误报说明</note>';
  assert.equal(parseRouterOutput(`<task>测试 ${note}</task>`).tasks[0].prompt, `测试 ${note}`);
  const { say, msgs } = await setup(`${note}<reply>检查卡住了，要取消吗？</reply>`, { tasks: topicTasks(), stream: true });
  await say({ kind: 'alert', taskId: 't1' });
  assert.deepEqual(msgs(), [
    ['主聊天流', 'text', '<at user_id="owner"></at> 【t1 任务】\n检查卡住了，要取消吗？'],
    ['话题 a1', 'text', '检查卡住了，要取消吗？'],
  ]);
});
