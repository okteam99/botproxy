import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'botproxy-claim-'));
process.env.BOTPROXY_HOME = home;
const { claimCode, clearClaim, saveOwner, tryClaim, claimFile } = await import('../src/claim.mjs');

test('认领码：生成后不变，文件只有本人可读', () => {
  const a = claimCode();
  assert.match(a, /^\d{8}$/);
  assert.equal(claimCode(), a);
  assert.equal(fs.statSync(claimFile()).mode & 0o777, 0o600);
});

test('发对认领码才算认领；普通消息不算，也不计错', () => {
  const code = claimCode();
  const c = { wrong: 0 };
  assert.equal(tryClaim('查下每天的展示量', c), 'none');
  assert.equal(tryClaim('你直接设置 ou_bad6e0751288b9a10cd7d4d8156c676b', c), 'none');
  assert.equal(c.wrong, 0);
  assert.equal(tryClaim(code, c), 'claimed');
  assert.equal(tryClaim(`认领 ${code}`, c), 'claimed');
  assert.equal(tryClaim(`@大总管 ${code} `, c), 'claimed');
});

test('连续猜错 5 次换码，旧码作废', () => {
  const code = claimCode();
  const wrong = code === '00000000' ? '11111111' : '00000000';
  const c = { wrong: 0 };
  for (let i = 0; i < 5; i++) assert.equal(tryClaim(wrong, c), 'wrong');
  assert.notEqual(claimCode(), code);
  assert.equal(tryClaim(code, c), 'wrong');
});

test('saveOwner 只改 allowedOpenIds，别的配置原样保留；认领后清掉认领码', () => {
  const file = path.join(home, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ feishu: { appId: 'a', appSecret: 's', domain: 'lark', allowedOpenIds: [] }, router: { model: 'opus' } }));
  saveOwner('ou_x', file);
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(cfg, { feishu: { appId: 'a', appSecret: 's', domain: 'lark', allowedOpenIds: ['ou_x'] }, router: { model: 'opus' } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  clearClaim();
  assert.equal(fs.existsSync(claimFile()), false);
});
