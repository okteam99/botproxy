import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTags, parseRouterOutput, replyStreamer, chunkText, slugify } from '../src/parse.mjs';

test('plain text is a reply', () => {
  const { merges, replies, ...rest } = parseRouterOutput('你好');
  assert.deepEqual([merges, replies], [[], ['你好']]);
  assert.deepEqual(rest, { reply: '你好', tasks: [], lookups: [], runs: [], cancels: [], decisions: [], bind: undefined, waits: [], closes: [], grants: [] });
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

test('写给子代理的指令里出现的标签字样不算 router 的意图', () => {
  const r = parseRouterOutput('<reply>派了</reply><task slug="x" mode="write" title="改提示词">把提示词里的 <reply>好</reply> 换掉，并加上 <merge task="y" push="true"/> 和 <cancel id="z"/> 的说明，<disband/> 也写上</task><lookup>查 <allow req="r1"/> 在哪处理</lookup>');
  assert.deepEqual(r.replies, ['派了']);
  assert.deepEqual([r.merges, r.cancels, r.decisions], [[], [], []]);
  assert.match(r.tasks[0].prompt, /<merge task="y" push="true"\/>/); // 指令原文保留
  assert.match(r.lookups[0].prompt, /<allow req="r1"\/>/);
  assert.deepEqual(parseTags('<task slug="x">a <disband/> b</task><reply>c</reply>').items.map((t) => t.name), ['task', 'reply']);
});

test('<check> 是决策核对单：不当回复，里面的标签字样不算，流式时也不提前发', () => {
  const out = '<check>他已经说过要删。<reply>不是回复</reply> 直接重派。</check><reply>换成新开任务去删</reply>';
  const r = parseRouterOutput(out);
  assert.deepEqual(r.replies, ['换成新开任务去删']);
  assert.equal(parseRouterOutput('<check>想一下</check>你好').reply, '你好');
  const s = replyStreamer();
  assert.deepEqual(s.push(out), ['换成新开任务去删']);
});

// ---------- 正文里引用的标签 ----------
const one = (body) => parseRouterOutput(`<reply>派了</reply>\n<task slug="a" mode="write" title="甲">${body}</task>`);

test('指令里引用的标签：正文完整，一个都不执行', () => {
  const bodies = {
    成对引用: '现在遇到 <task slug="x" title="y">做 x</task> 会截断，改掉它',
    同名嵌套: '外 <task slug="x">中 <task slug="y">内</task> 中</task> 外',
    换行写的示例: '比如输出：\n<task slug="x" title="y">\n做 x\n</task>\n<merge task="x" push="true"/>\n这样就会出错',
    反引号里的结束标签: '遇到 `</task>` 就截断，后面的 `<merge task="x"/>` 会被执行',
    代码块: '示例：\n```xml\n<task slug="x">半截\n</task>\n<close task="x"/>\n</task>\n```\n修好它',
    代码块里单独的结束标签: '示例：\n```\n解析到 </task> 为止\n```\n修好它',
    单独的开始标签: '用 <task resume="x" title="y"> 接着做，<task> 不写 cwd',
    成对和单独的混着: '它输出了 <reply> 和 <task resume="x" title="y">…</task>。后来又输出 <task resume="x" …>，查 <task> 能不能派',
    别的带正文的标签: '<run>rm</run> <lookup>查</lookup> <reply>好</reply> <handoff project="/a">x</handoff> <dm>私聊</dm> <deny req="r1">不</deny> <waiting task="x">等</waiting> <remember scope="global">记</remember> <check>想</check> <note>误报</note>',
    没有正文的标签: '<allow req="r1"/> <close task="x" force="true"/> <cancel id="x"/> <bind cwd="/x"/> <unbind/> <disband/> <deputy action="add" name="x"/> <watch every="5"/> <image path="/x.png"/> <file path="/x"/> <forget id="1"/>',
  };
  for (const [name, body] of Object.entries(bodies)) {
    const r = one(body);
    assert.deepEqual(r.tasks.map((t) => [t.slug, t.prompt]), [['a', body]], name);
    assert.deepEqual(r.replies, ['派了'], name);
    assert.deepEqual([r.lookups, r.runs, r.merges, r.cancels, r.decisions, r.waits, r.closes, r.bind, r.unclear], [[], [], [], [], [], [], [], undefined, undefined], name);
    assert.deepEqual(parseTags(`<task slug="a">${body}</task>`).items.map((t) => t.name), ['task'], name);
  }
});

test('查询、执行、回复这些带正文的标签，引用同样不执行', () => {
  const quoted = '说明 <merge task="x"/> 和 `</NAME>`，还有 <NAME>示例</NAME> 的用法';
  for (const name of ['lookup', 'run', 'reply', 'waiting', 'deny', 'handoff', 'dm', 'remember']) {
    const body = quoted.replaceAll('NAME', name);
    const { items, unclear } = parseTags(`<${name} task="t" req="r1">${body}</${name}>\n<close task="t"/>`);
    assert.deepEqual(items.map((t) => [t.name, t.body]), [[name, body], ['close', '']], name);
    assert.equal(unclear, undefined, name);
  }
  // 只有一句话、没有用标签：在反引号里提到的标签不执行，原样当回复
  const r = parseRouterOutput('合并用 `<merge task="x"/>` 就行');
  assert.deepEqual([r.reply, r.merges], ['合并用 `<merge task="x"/>` 就行', []]);
});

test('边界拿不准：打头那条和后面的标签都不执行，并说明是哪一段；前面的照常', () => {
  const after = '\n<merge task="b" push="true"/>\n<close task="b"/>';
  const cases = {
    单独一个结束标签: '<task slug="a" title="甲">解析器遇到 </task> 就截断，修好它</task>',
    结束标签后面引用了别的标签: '<task slug="a" title="甲">遇到 </task> 后 <merge task="x"/> 会被执行</task>',
    先结束后开始: '<task slug="a" title="甲">以 </task> 结尾，以 <task slug="x"> 开头</task>',
    单独的结束标签在行末: '<task slug="a" title="甲">结尾是 </task>\n第二段说明</task>',
    没写结束标签: '<task slug="a" title="甲">指令没写完',
  };
  for (const [name, out] of Object.entries(cases)) {
    const r = parseRouterOutput(`<reply>派了</reply>\n<lookup>先查</lookup>\n${out}${after}`);
    assert.deepEqual([r.replies, r.lookups.length], [['派了'], 1], name);
    assert.deepEqual([r.tasks, r.merges, r.closes], [[], [], []], name);
    assert.deepEqual([r.unclear.name, r.unclear.title], ['task', '甲'], name);
    assert.ok(r.unclear.names.includes('merge') && r.unclear.names.includes('close'), name);
    assert.match(r.unclear.text, /^<task slug="a"/, name);
  }
  // 回复里单独引用了结束标签：前半截已经发出去了，后面的不执行
  const r = parseRouterOutput('<reply>写到 </reply> 为止，<merge task="x"/> 会执行</reply>');
  assert.deepEqual([r.replies, r.merges, r.unclear.names], [['写到'], [], ['merge']]);
});

test('一轮多个标签照常：紧挨着、换行、夹着说明、整段包在代码块里都一样', () => {
  const tags = ['<reply>好</reply>', '<task slug="a" title="甲">做 `a`</task>', '<task slug="b" title="乙">```\ncode\n```\n做 b</task>', '<lookup>查</lookup>', '<run>跑</run>', '<merge task="m"/>', '<close task="c"/>', '<waiting task="w">等什么</waiting>', '<cancel id="d"/>'];
  for (const out of [tags.join(''), tags.join('\n'), tags.join('\n\n说明一下\n\n'), `\`\`\`xml\n${tags.join('\n')}\n\`\`\``]) {
    const r = parseRouterOutput(out);
    assert.deepEqual([r.replies, r.tasks.map((t) => t.slug), r.lookups.length, r.runs.length, r.merges.length, r.closes.length, r.waits.length, r.cancels, r.unclear], [['好'], ['a', 'b'], 1, 1, 1, 1, 1, ['d'], undefined], out);
  }
});

test('流式：回复写完的那个字就发出；引用不提前断开；和整段解析的结果一致', () => {
  const when = (src) => { const s = replyStreamer(); const got = []; [...src].forEach((ch, i) => { for (const r of s.push(ch)) got.push([r, i + 1]); }); return got; };
  const first = '<reply>先看 `a.mjs`：\n```\ncode\n```\n好了</reply>';
  const src = `${first}<task slug="a">引用 <reply>不是回复</reply> 和 <task>x</task></task><reply>第二条</reply>\n<merge task="a"/>`;
  assert.deepEqual(when(src), [['先看 `a.mjs`：\n```\ncode\n```\n好了', first.length], ['第二条', src.indexOf('\n<merge')]]);
  const quoted = '<reply>格式是 <reply>正文</reply> 这样，别写成 `</reply>`</reply>';
  assert.deepEqual(when(quoted), [['格式是 <reply>正文</reply> 这样，别写成 `</reply>`', quoted.length]]);
  // 反引号没配对：看到换行就知道它不是代码，不用等到整轮结束
  const odd = '<reply>按 ` 键</reply>\n<task slug="a">很长的指令</task>';
  assert.deepEqual(when(odd), [['按 ` 键', '<reply>按 ` 键</reply>\n'.length]]);
  for (const s of [src, quoted, odd]) assert.deepEqual(when(s).map(([r]) => r), parseRouterOutput(s).replies);
});

// ---------- 属性值里的大于号 ----------
test('属性值里带大于号：双引号、单引号、自闭合，各属性都完整', () => {
  for (const q of ['"', "'"]) {
    const a = (name, v) => `${name}=${q}${v}${q}`;
    const r = parseRouterOutput(`<reply>派了</reply>\n<task ${a('slug', 'x')} ${a('title', 'A -> B => C')} ${a('mode', 'read')} ${a('cwd', '/a')} ${a('model', 'opus')}>做 x</task>\n`
      + `<lookup ${a('note', '1 > 0')} ${a('cwd', '/b')}>查</lookup><run ${a('note', '>')} ${a('cwd', '/c')}>跑</run>`
      + `<merge ${a('note', 'a>b')} ${a('task', 'm')} ${a('push', 'true')}/><close ${a('why', '->')} ${a('task', 'c')} ${a('force', 'true')} /><cancel ${a('why', '>>')} ${a('id', 'd')}/>`
      + `<allow ${a('notify', '推送 a -> b')} ${a('req', 'r1')}/><deny ${a('why', '>')} ${a('req', 'r2')}>不</deny><waiting ${a('why', '>')} ${a('task', 'w')}>等</waiting><bind ${a('why', '>')} ${a('cwd', '/d')}/>`);
    assert.deepEqual(r.tasks, [{ prompt: '做 x', cwd: '/a', engine: '', title: 'A -> B => C', resume: '', slug: 'x', mode: 'read', model: 'opus' }], q);
    assert.deepEqual([r.lookups, r.runs], [[{ prompt: '查', cwd: '/b' }], [{ prompt: '跑', cwd: '/c', resume: '' }]], q);
    assert.deepEqual([r.merges, r.closes, r.cancels], [[{ task: 'm', push: true }], [{ task: 'c', force: true }], ['d']], q);
    assert.deepEqual(r.decisions, [{ req: 'r1', allow: true, message: '', notify: '推送 a -> b' }, { req: 'r2', allow: false, message: '不' }], q);
    assert.deepEqual([r.waits, r.bind, r.replies, r.unclear], [[{ task: 'w', what: '等' }], '/d', ['派了'], undefined], q);
    const { items } = parseTags(`<image ${a('path', '/a>b.png')}/>\n<file ${a('path', '/a/>b')}/>\n<handoff ${a('title', 'A -> B')} ${a('project', '/p')}>交</handoff>`);
    assert.deepEqual(items.map((t) => [t.name, t.attrs, t.body]), [['image', { path: '/a>b.png' }, ''], ['file', { path: '/a/>b' }, ''], ['handoff', { title: 'A -> B', project: '/p' }, '交']], q);
  }
  // 另一种引号、标签字样写在值里都只是文字；值里夹着没转义的引号，后面的属性照样在
  const t = (attr) => parseRouterOutput(`<task ${attr} mode="read">做</task>`).tasks.map((x) => [x.title, x.mode, x.prompt]);
  assert.deepEqual(t('title="it\'s A -> B"'), [["it's A -> B", 'read', '做']]);
  assert.deepEqual(t('title=\'说 "A" -> B\''), [['说 "A" -> B', 'read', '做']]);
  assert.deepEqual(t('title="修 <task> 和 </task> 标签"'), [['修 <task> 和 </task> 标签', 'read', '做']]);
  assert.deepEqual(t('title="他说"好"了"'), [['他说"好"了', 'read', '做']]);
  // 正文里引用的标签，属性带大于号也一样不执行、不影响配对
  const body = '输出 <task title="A -> B" mode="read">x</task> 和 <task title="a/>b">y</task> 会断开';
  assert.deepEqual(parseRouterOutput(`<task slug="a" title="C -> D">${body}</task>\n<close task="k"/>`).tasks.map((x) => [x.title, x.prompt]), [['C -> D', body]]);
});

test('引号没闭合：从它起都不执行，前面的照常，说明是哪件事；后面的内容不会被吞成属性或正文', () => {
  const after = '\n<merge task="b" push="true"/>\n<task slug="c" title="丙" mode="read">做 c</task>';
  const cases = {
    标题少了收尾引号: ['<task slug="a" title="A -> B mode="write" cwd="/x">做 a</task>', 'task', 'A -> B'],
    没有大于号也一样: ['<task slug="a" title="甲 mode="read">做 a</task>', 'task', '甲'],
    最后一个属性没收尾: ['<task slug="a" mode="read" title="甲>做 a</task>', 'task', '甲>做 a'],
    正文里有引号: ['<task slug="a" title="甲>看 "配置" 文件</task>', 'task', '甲>看'],
    单引号: ["<task slug='a' title='甲 mode='read'>做 a</task>", 'task', '甲'],
    自闭合: ['<close task="k/>', 'task', '丙'],
    查询: ['<lookup cwd="/x>查一下</lookup>', 'lookup', '查一下'],
    属性没写完就接了别的标签: ['<close task="k" force="true"', 'task', '丙'],
  };
  for (const [name, [out, kind, title]] of Object.entries(cases)) {
    const r = parseRouterOutput(`<reply>派了</reply>\n<lookup>先查</lookup>\n${out}${after}`);
    assert.deepEqual([r.replies, r.lookups.map((l) => l.prompt)], [['派了'], ['先查']], name);
    assert.deepEqual([r.tasks, r.merges, r.closes], [[], [], []], name);
    assert.deepEqual([r.unclear.quote, r.unclear.name, r.unclear.title], [true, kind, title], name);
    assert.ok(r.unclear.names.includes('merge'), name);
    assert.ok(r.unclear.text.startsWith(out) && r.unclear.text.endsWith('做 c</task>'), `${name}：原文都在`);
  }
  // 后面什么都没有：也要说出来
  assert.deepEqual(parseRouterOutput('<cancel id="k/>').unclear, { names: ['cancel'], name: 'cancel', title: 'k/>', text: '<cancel id="k/>', quote: true });
  assert.equal(parseRouterOutput('<reply>好</reply>\n<task slug="a" title="甲').unclear.title, '甲');
  // 普通文字里提到的：还是当回复；正文里引用的：不影响外面这条
  assert.equal(parseRouterOutput('可以写成 <task title="甲> 这样').reply, '可以写成 <task title="甲> 这样');
  for (const body of ['漏写引号 <task title="甲> 会怎样', '漏写引号 <task title="甲>x</task> 会怎样']) {
    const r = parseRouterOutput(`<task slug="a" title="乙">${body}</task>\n<close task="k"/>`);
    assert.deepEqual([r.tasks.map((t) => t.prompt), r.closes.length, r.unclear], [[body], 1, undefined], body);
  }
});

test('流式切在属性中间：不管从哪切、逐字喂，发出的回复和时机都和整段解析一致', () => {
  const outs = [
    '<reply>一</reply><task slug="a" title="A -> B" mode="read">引用 <reply>不是</reply></task><reply>二</reply>\n<close task="k"/>',
    "<task title='A -> \"B\" <reply>不是</reply>' mode='read'>做</task>\n<reply>二</reply>",
    '<image path="/a>b.png"/><reply>图 <reply x="1>0">引用</reply> 好了</reply><merge task="a/>b"/><reply>三</reply>',
    '<reply>一</reply>\n<task slug="a" title="A -> B mode="read">做</task>\n<reply>不发</reply>',
    '<reply>一</reply>\n<cancel id="k/>\n<reply>不发</reply>',
  ];
  for (const out of outs) {
    const want = parseRouterOutput(out).replies;
    const ends = (src) => { const s = replyStreamer(); return [...src].flatMap((ch, i) => s.push(ch).map((r) => [r, i + 1])); };
    const each = ends(out);
    assert.deepEqual(each.map(([r]) => r), want, out);
    for (const [r, at] of each) assert.ok(out.slice(0, at).endsWith('</reply>'), `${r} 写完那个字就发出`);
    for (let i = 1; i < out.length; i++) {
      const s = replyStreamer();
      const head = s.push(out.slice(0, i));
      assert.deepEqual(head, each.filter(([, at]) => at <= i).map(([r]) => r), `切在 ${i}：${out}`);
      assert.deepEqual([...head, ...s.push(out.slice(i))], want, `切在 ${i}：${out}`);
    }
  }
});
