// 任务分支里的内容有没有着落：不数「有多少提交不在上游」，而是找出真正缺的那几个提交和文件。
// 一个提交算有着落：已经在某个落点（上游、main、staging）的历史里；有等价补丁；整段被 squash 进去过；
// 它改的文件合进落点后不会再有变化；或者它是没有手工改动的合并提交。查不了的如实标成 unsure，不当成没问题。
// 只读：不碰工作区、索引和引用。提交号、引用都只作为位置参数传入。
import { run } from './git-run.mjs';

const BIG = 8_000_000;
const MAX_COMMITS = 300; // 逐个看的提交上限，超过就如实说查不完
const BUDGET_MS = 25_000; // 每轮输入都要查，不能无限等
const SHA = /^[0-9a-f]{40,64}$/;

/** 提交说明、文件名会进系统消息和飞书消息：去掉尖括号和换行，免得被当成标签或 @。 */
const plain = (s, n) => { const t = String(s).replace(/[\s\0]+/g, ' ').replace(/</g, '〈').replace(/>/g, '〉').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
/** 同一个路径，或其中一个是另一个的目录 / 冲突时被改名的副本（x~branch）。 */
const touches = (changed, f) => changed.has(f) || [...changed].some((d) => d.startsWith(`${f}/`) || d.startsWith(`${f}~`) || f.startsWith(`${d}/`));

const cache = new Map();

/**
 * refs: [{ name, sha }] 落点，第一个是主要的。
 * 返回 { missing: [{ sha, subject, files }], unsure: [{ sha, subject, files, why }] }，两个都空 = 全部有着落；连提交都列不出来时返回 null。
 */
export async function findUnlanded(repo, tip, refs) {
  const key = JSON.stringify([repo, tip, refs.map((r) => r.sha)]);
  if (cache.has(key)) return cache.get(key);
  const r = await inspect(repo, tip, refs);
  // 没查完的不记，下次再查
  if (r && !r.incomplete) { cache.set(key, r); if (cache.size > 200) cache.delete(cache.keys().next().value); }
  return r;
}

async function inspect(repo, tip, refs) {
  const until = Date.now() + BUDGET_MS;
  const exec = (cmd, args, opts = {}) => run(cmd, args, { maxChars: BIG, group: true, ...opts, timeoutSec: Math.max(1, Math.min(15, (until - Date.now()) / 1000)) });
  const git = (...args) => exec('git', ['-C', repo, ...args]);
  const read = async (...args) => { const r = await git(...args); return r.code === 0 && !r.cut ? r.out : null; };
  const names = (out) => out.split('\0').filter(Boolean);

  const list = await read('rev-list', '--topo-order', '--parents', tip, '--not', ...refs.map((r) => r.sha));
  if (list === null) return null;
  let left = list.split('\n').filter(Boolean).map((l) => { const [sha, ...parents] = l.split(' '); return { sha, parents }; });
  if (!left.length) return { missing: [], unsure: [] };
  const all = left;
  let incomplete = false;

  // 逐条 cherry-pick / rebase 进去的：上游历史里有等价补丁，后来又被改掉也算进去过
  for (const ref of refs) {
    const out = await read('cherry', ref.sha, tip);
    if (out === null) { incomplete = true; continue; }
    const same = new Set(out.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2)));
    left = left.filter((c) => !same.has(c.sha));
  }
  const tooMany = left.length > MAX_COMMITS;

  // 每个提交自己改了哪些文件。合并提交只看手工改动：和 Git 自动合并的结果比，没有差别就没有自己的内容
  for (const c of tooMany ? [] : left) {
    const merge = c.parents.length > 1;
    const out = !merge ? await read('diff-tree', '-r', '--root', '--no-commit-id', '--name-only', '--no-renames', '-z', c.sha)
      : c.parents.length === 2 ? await read('show', '--remerge-diff', '--no-ext-diff', '--no-textconv', '--format=', '--name-only', '-z', c.sha)
        : await read('diff-tree', '-r', '-c', '--no-commit-id', '--name-only', '-z', c.sha);
    if (out === null) { c.unread = true; incomplete = true; } else c.files = names(out);
    c.merge = merge;
  }
  left = left.filter((c) => c.unread || tooMany || c.files.length);
  if (!left.length) return { missing: [], unsure: [], ...(incomplete && { incomplete }) };

  // 把整个分支合进落点试一遍（不写引用），看哪些文件会变；冲突的文件也算会变。一个文件在某个落点里有着落：
  // 内容已经一样；或者合进去不会再变，而且落点里有这个文件。落点把文件改了名时，改动会落到分支没碰过的路径上，这时只认内容一样的
  for (const ref of refs) {
    const whole = await git('merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', ref.sha, tip);
    const [tree, ...conflicts] = names(whole.out);
    if ((whole.code !== 0 && whole.code !== 1) || whole.cut || !SHA.test(tree || '')) { incomplete = true; continue; }
    if (whole.code === 0 && tree === await read('rev-parse', `${ref.sha}^{tree}`)) return { missing: [], unsure: [] };
    const [moved, now, own] = [
      await read('diff-tree', '-r', '--name-only', '--no-renames', '-z', ref.sha, tree),
      await read('diff-tree', '-r', '--name-status', '--no-renames', '-z', ref.sha, tip),
      await read('log', '--format=', '--name-only', '--no-renames', '-z', `${ref.sha}..${tip}`),
    ];
    if (moved === null || now === null || own === null) { incomplete = true; continue; }
    const changed = new Set([...names(moved), ...conflicts]);
    const status = new Map(names(now).map((x, i, l) => [l[i + 1], x]).filter((_, i) => i % 2 === 0)); // 路径 → 落点到分支的差别（A = 落点里没有）
    const mine = new Set([...names(own), ...left.flatMap((c) => c.files || [])]);
    const stray = [...changed].some((f) => !mine.has(f));
    const landed = (f) => !status.has(f) || (!stray && status.get(f) !== 'A' && !touches(changed, f));
    for (const c of left) if (c.files) c.files = c.files.filter((f) => !landed(f));
  }
  left = left.filter((c) => c.unread || tooMany || c.files.length);

  // squash 之后同样的行又被改过：文件对不上了，但历史里有一个提交的补丁等于「分支到某个提交为止的全部改动」
  for (const ref of refs) {
    if (!left.length || tooMany) break;
    const pipe = (script, ...args) => exec('sh', ['-c', script, 'sh', ...args], { cwd: repo });
    const log = await pipe('git log --no-merges --no-renames --binary -p --format=%H "$1..$2" | git patch-id --stable', tip, ref.sha);
    if (log.code !== 0 || log.cut) { incomplete = true; continue; }
    const ids = new Set(log.out.split('\n').map((l) => l.split(' ')[0]).filter(Boolean));
    if (!ids.size) continue;
    for (const c of all.slice(0, 30)) { // 从最新的往前试：对不上的可能只剩中间某个提交，squash 的却是到它后面为止
      if (!left.length) break;
      const diff = await pipe('git diff --no-renames --binary "$1...$2" | git patch-id --stable', ref.sha, c.sha);
      if (!ids.has(diff.out.split(' ')[0])) continue;
      const inside = new Set((await read('rev-list', c.sha, '--not', ref.sha) || '').split('\n'));
      left = left.filter((x) => !inside.has(x.sha));
    }
  }

  const out = { missing: [], unsure: [], ...(incomplete && { incomplete }) };
  for (const c of left.slice(0, tooMany ? 1 : left.length)) {
    const item = { sha: c.sha.slice(0, 9), subject: await read('show', '-s', '--format=%s', c.sha) || '', files: c.files || [] };
    if (tooMany) out.unsure.push({ ...item, why: `有 ${left.length} 个提交对不上，太多，没有逐个查` });
    else if (c.unread) out.unsure.push({ ...item, why: '读不到它改了什么' });
    else if (c.merge) out.unsure.push({ ...item, why: '合并提交里有手工改动' });
    else if (incomplete) out.unsure.push({ ...item, why: '检查没有跑完' });
    else out.missing.push(item);
  }
  return out;
}

/** 列出提交和文件，一行写完：abc123456「说明」（a.md、b.md 等 5 个文件）。 */
export function describeCommits(items, max = 5) {
  const one = (c) => {
    const files = c.files.slice(0, 3).map((f) => plain(f, 80)).join('、') + (c.files.length > 3 ? ` 等 ${c.files.length} 个文件` : '');
    return `${c.sha}「${plain(c.subject, 50)}」${files || c.why ? `（${[c.why, files].filter(Boolean).join('：')}）` : ''}`;
  };
  return items.slice(0, max).map(one).join('、') + (items.length > max ? ` 等 ${items.length} 个` : '');
}
