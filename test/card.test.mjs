import test from 'node:test';
import assert from 'node:assert/strict';
import { extractContent } from '../src/transports.mjs';

const card = (c) => extractContent({ message_type: 'interactive', content: JSON.stringify(c) });

test('卡片消息（飞书转成的简化结构）：标题、每行文字、链接都取出来', () => {
  const got = card({ title: '🚨 业务异常监控 · 13:20–13:40', elements: [
    [{ tag: 'text', text: '【请求质量】' }],
    [{ tag: 'text', text: 'Placement Cantika.com_Content Assistant · 本时段请求 246 次 · ' }, { tag: 'a', text: 'DMD-473', href: 'https://x.example/DMD-473' }],
    [{ tag: 'text', text: '- API 错误率(平台侧):12.2%(基线 0.8%)' }],
    [{ tag: 'img', image_key: 'img_1' }],
  ] });
  assert.match(got.text, /^\[卡片消息\]\n🚨 业务异常监控/);
  assert.match(got.text, /本时段请求 246 次 · DMD-473（https:\/\/x\.example\/DMD-473）/);
  assert.match(got.text, /API 错误率\(平台侧\):12\.2%/);
  assert.deepEqual(got.files, [{ type: 'image', key: 'img_1' }]);
});

test('卡片消息（原始卡片 JSON，含 2.0 的 body.elements）', () => {
  const got = card({ header: { title: { tag: 'plain_text', content: '部署失败' } }, body: { elements: [
    { tag: 'markdown', content: '**服务** gateway\n错误：超时' },
    { tag: 'div', text: { tag: 'lark_md', content: '重试 3 次' } },
    { tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '查看日志' }, url: 'https://x.example/log' }] },
  ] } });
  for (const w of ['部署失败', '**服务** gateway', '重试 3 次', '查看日志', 'https://x.example/log']) assert.ok(got.text.includes(w), w);
});

test('空卡片读不出内容时返回 null（照旧回「看不了」）；别的类型不受影响', () => {
  assert.equal(card({}), null);
  assert.deepEqual(extractContent({ message_type: 'text', content: '{"text":"hi"}' }), { text: 'hi', files: [] });
  assert.equal(extractContent({ message_type: 'sticker', content: '{}' }), null);
});
