import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { REQUIRED_SCOPES, missingScopes, missingText, scopesJson, checklistText } from '../src/scopes.mjs';

const ALL = REQUIRED_SCOPES.map((s) => s.scope);

test('权限齐了不报缺；一项没开全报', () => {
  assert.deepEqual(missingScopes(ALL), []);
  assert.equal(missingScopes([]).length, REQUIRED_SCOPES.length);
  assert.equal(missingText([]), '');
});

test('没开「获取群组中所有消息」会被点名，并说明后果和要发布', () => {
  const miss = missingScopes(ALL.filter((s) => s !== 'im:message.group_msg'));
  assert.deepEqual(miss.map((s) => s.scope), ['im:message.group_msg']);
  const text = missingText(miss);
  assert.match(text, /im:message\.group_msg/);
  assert.match(text, /@ bot/);
  assert.match(text, /发布/);
});

test('开的是拆细的权限也算数', () => {
  const granted = ['im:message', 'im:message.p2p_msg:readonly', 'im:message.group_msg', 'im:chat:create', 'im:message.reactions:read', 'im:resource:upload'];
  assert.deepEqual(missingScopes(granted), []);
});

test('SKILL.md 和 README 里的批量导入 JSON 与代码里的清单一致', () => {
  for (const f of ['skill/SKILL.md', 'README.md']) {
    assert.ok(fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').includes(scopesJson()), `${f} 的权限清单和 src/scopes.mjs 不一致`);
  }
  for (const s of ALL) assert.ok(checklistText().includes(s));
});
