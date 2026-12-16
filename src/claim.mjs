// 认领 owner：bot 还没有 owner 时，守护进程在本机生成一个一次性的认领码（只写在本机文件和日志里）。
// 能看到这台机器的人把认领码发给 bot，就成为 owner，并写进配置文件——不用手改配置、不用重启。
// 认领码是「这个人确实控制着这台机器」的凭据：没有它，谁先给 bot 发消息谁就是 owner，等于把机器交给陌生人。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME, paths } from './config.mjs';

export const claimFile = () => path.join(HOME, 'claim-code');
const MAX_WRONG = 5; // 连续猜错这么多次就换一个码

const fresh = () => String(crypto.randomInt(0, 1e8)).padStart(8, '0');

/** 取当前认领码；没有就生成一个。 */
export function claimCode({ renew = false } = {}) {
  const f = claimFile();
  if (!renew) { try { const c = fs.readFileSync(f, 'utf8').trim(); if (/^\d{8}$/.test(c)) return c; } catch { /* 还没有 */ } }
  const code = fresh();
  fs.writeFileSync(f, code + '\n', { mode: 0o600 });
  return code;
}

export function clearClaim() { try { fs.unlinkSync(claimFile()); } catch { /* 本来就没有 */ } }

/** 把 owner 写进配置文件（只动 feishu.allowedOpenIds，其余原样保留）。 */
export function saveOwner(openId, file = paths.config) {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 没有配置文件：新建 */ }
  user.feishu = { ...(user.feishu || {}), allowedOpenIds: [openId] };
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(user, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * 处理没有 owner 时收到的一条消息。返回 'claimed'（发的是对的认领码）| 'wrong'（像认领码但不对）| 'none'（不是认领码）。
 * 猜错 MAX_WRONG 次后换码，避免被人一个个试出来。
 */
export function tryClaim(text, counter = { wrong: 0 }) {
  const m = /(?:^|[^\d])(\d{8})\s*$/.exec(String(text || ''));
  if (!m) return 'none';
  const code = claimCode();
  const a = Buffer.from(m[1]); const b = Buffer.from(code);
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return 'claimed';
  if (++counter.wrong >= MAX_WRONG) { counter.wrong = 0; claimCode({ renew: true }); }
  return 'wrong';
}
