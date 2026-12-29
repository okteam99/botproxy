import test from 'node:test';
import assert from 'node:assert/strict';
import util from 'node:util';
import { createRequire } from 'node:module';
import { safeLarkLogger, redactString } from '../src/redact.mjs';

const require = createRequire(import.meta.url);
const axios = require(require.resolve('axios', { paths: [require.resolve('@larksuiteoapi/node-sdk')] }));

const SECRET = 'FAKE-secret-9f8e7d6c5b4a';
const TOKEN = 't-g1044FAKEtoken0000xyz';

function fakeAxiosError() {
  const config = {
    url: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
    method: 'post',
    data: JSON.stringify({ app_id: 'cli_a', app_secret: SECRET }),
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
  };
  const request = { protocol: 'https:', host: 'open.feishu.cn', path: '/x', _header: `POST /x\r\nAuthorization: Bearer ${TOKEN}\r\n` };
  const response = { status: 500, statusText: 'err', data: { code: 10014, msg: `bad app_secret=${SECRET}` }, headers: {}, config, request };
  const e = new axios.AxiosError(`failed with app_secret: "${SECRET}"`, 'ERR_BAD_RESPONSE', config, request, response);
  return e;
}

/** 收集 logger 真正交给 console 的内容，按 console 的方式格式化成文本。 */
function capture() {
  const lines = [];
  const out = {};
  for (const m of ['log', 'warn', 'info', 'debug', 'trace']) out[m] = (...a) => lines.push([m, util.format(...a)]);
  return { out, lines, text: () => lines.map((l) => l[1]).join('\n') };
}

test('AxiosError printed through safe logger contains no secret or token', () => {
  const c = capture();
  const logger = safeLarkLogger({ out: c.out }); // 不靠传入的原值，只靠字段剔除和模式替换
  const e = fakeAxiosError();
  logger.error(e);
  logger.error('[', e, ']', { config: e.config });
  const text = c.text();
  assert.ok(!text.includes(SECRET), text);
  assert.ok(!text.includes(TOKEN), text);
  assert.match(text, /\[REDACTED\]/);
  assert.match(text, /ERR_BAD_RESPONSE/); // 有用的信息还在
  assert.match(text, /tenant_access_token\/internal/);
  assert.equal(c.lines[0][0], 'log'); // error 和 SDK 默认一样走 console.log
  assert.ok(c.lines[0][1].startsWith('[error]:'));
});

test('SDK-formatted error objects (formatErrors shape) are also cleaned', () => {
  const c = capture();
  const logger = safeLarkLogger({ out: c.out, secrets: [SECRET] });
  const e = fakeAxiosError();
  logger.error([{ message: e.message, config: { data: e.config.data, url: e.config.url, method: 'post' }, request: { host: 'x' }, response: { data: e.response.data, status: 500 } }]);
  logger.warn(`tenant_access_token=${TOKEN}&x=1`);
  logger.info({ tenant_access_token: TOKEN, nested: { appSecret: SECRET } });
  const text = c.text();
  assert.ok(!text.includes(SECRET), text);
  assert.ok(!text.includes(TOKEN), text);
  assert.deepEqual(c.lines.map((l) => l[0]), ['log', 'warn', 'info']);
});

test('redactString handles common shapes', () => {
  assert.equal(redactString('{"app_secret":"abc123"}'), '{"app_secret":"[REDACTED]"}');
  assert.equal(redactString('Authorization: Bearer t-xyz'), 'Authorization: [REDACTED]');
  assert.equal(redactString('plain message'), 'plain message');
});

test('Client and WSClient both receive the safe logger', async () => {
  const { feishuTransport } = await import('../src/transports.mjs');
  const got = {};
  class Client { constructor(o) { got.client = o; } }
  class WSClient { constructor(o) { got.ws = o; } async start() {} }
  const lark = { Client, WSClient, EventDispatcher: class { register() { return this; } }, Domain: { Feishu: 0, Lark: 1 }, LoggerLevel: { info: 3 } };
  const t = await feishuTransport({ feishu: { appId: 'a', appSecret: SECRET, domain: 'feishu' } }, lark);
  assert.equal(typeof got.client.logger?.error, 'function');
  if (t.start) { try { await t.start(() => {}); } catch {} }
  assert.ok(got.ws, 'WSClient constructed');
  assert.equal(got.ws.logger, got.client.logger);
  assert.equal(got.ws.loggerLevel, 3);
});
