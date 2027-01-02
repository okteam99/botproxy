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
  const tooMany = all.length > MAX_COMMITS;

  // 每个提交自己改了哪些文件。合并提交只看手工改动：和 Git 自动合并的结果比，没有差别就没有自己的内容
  for (const c of tooMany ? [] : all) {
    c.merge = c.parents.length > 1;
    const out = !c.merge ? await read('diff-tree', '-r', '--root', '--no-commit-id', '--name-only', '--no-renames', '-z', c.sha)
      : c.parents.length === 2 ? await read('show', '--remerge-diff', '--no-ext-diff', '--no-textconv', '--format=', '--name-only', '-z', c.sha)
        : await read('diff-tree', '-r', '-c', '--no-commit-id', '--name-only', '-z', c.sha);
    if (out === null) { c.unread = true; incomplete = true; } else c.files = names(out);
  }
  left = all.filter((c) => c.unread || tooMany || c.files.length);
  if (!left.length) return { missing: [], unsure: [] };

  // 补丁进去过的：逐条 cherry-pick / rebase 的，或整段 squash 的（上游有一个提交等于「分支到某个提交为止的改动」，
  // 也可能是从上一次 squash 到某个提交为止）。后来又被改掉也算进去过。比较时不忽略空白：只差缩进的不是同一个改动
  const pipe = (script, ...args) => exec('sh', ['-c', script, 'sh', ...args], { cwd: repo });
  const flag = (await pipe('git patch-id --verbatim </dev/null')).code === 0 ? '--verbatim' : '--stable'; // 旧版 git 没有
  const show = '--no-renames --no-ext-diff --no-textconv --binary';
  const byPatch = new Set();
  for (const ref of refs) {
    if (tooMany) break;
    const ids = async (from, to) => {
      const r = await pipe(`git log --no-merges ${show} -p --format=%H "$1..$2" | git patch-id ${flag}`, from, to);
      if (r.code !== 0 || r.cut) { incomplete = true; return []; }
      return r.out.split('\n').filter(Boolean).map((l) => l.split(' '));
    };
    const theirs = new Set((await ids(tip, ref.sha)).map(([id]) => id));
    if (!theirs.size) continue;
    const single = new Set((await ids(ref.sha, tip)).filter(([id]) => theirs.has(id)).map(([, sha]) => sha));
    const here = new Set(all.filter((c) => single.has(c.sha)).map((c) => c.sha));
    const upTo = async (range) => theirs.has((await pipe(`git diff ${show} "$1" | git patch-id ${flag}`, range)).out.split(' ')[0]);
    for (const c of all.slice(0, 30).reverse()) { // 从旧到新：先认出前一次 squash，才能接着认后一次
      if (here.has(c.sha)) continue;
      const inside = ((await read('rev-list', c.sha, '--not', ref.sha)) || '').split('\n');
      const before = all.find((x) => here.has(x.sha) && inside.includes(x.sha));
      if (await upTo(`${ref.sha}...${c.sha}`) || (before && await upTo(`${before.sha}..${c.sha}`))) for (const sha of inside) here.add(sha);
    }
    for (const sha of here) byPatch.add(sha);
  }
  left = left.filter((c) => !byPatch.has(c.sha));
  if (!left.length) return { missing: [], unsure: [] };
  // 同一个文件有的改动进去过、有的没有：试合并看不出后来的撤回，这些文件只认内容一样的
  const partly = new Set(all.filter((c) => byPatch.has(c.sha)).flatMap((c) => c.files || []));

  // 把整个分支合进落点试一遍（不写引用），看哪些文件会变；冲突的文件也算会变。一个文件在某个落点里有着落：
  // 内容已经一样；或者合进去不会再变，而且落点里有这个文件。落点把文件改了名时，改动会落到分支没碰过的路径上，这时只认内容一样的
  for (const ref of refs) {
    if (tooMany) break;
    const whole = await git('merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', ref.sha, tip);
    const [tree, ...conflicts] = names(whole.out);
    if ((whole.code !== 0 && whole.code !== 1) || whole.cut || !SHA.test(tree || '')) { incomplete = true; continue; }
    const same = whole.code === 0 && tree === await read('rev-parse', `${ref.sha}^{tree}`); // 合进去什么都不变
    const log = (...args) => read('log', '--format=', '--name-only', '--no-renames', '-z', ...args, `${ref.sha}..${tip}`);
    const files = [...new Set(left.flatMap((c) => c.files || []))];
    const [moved, now, own, added, there] = [
      await read('diff-tree', '-r', '--name-only', '--no-renames', '-z', ref.sha, tree),
      await read('diff-tree', '-r', '--name-status', '--no-renames', '-z', ref.sha, tip),
      await log(), await log('--diff-filter=A'),
      files.length ? await read('--literal-pathspecs', 'ls-tree', '--name-only', '-z', ref.sha, '--', ...files.slice(0, 2000)) : '',
    ];
    if ([moved, now, own, added, there].includes(null) || files.length > 2000) { incomplete = true; continue; }
    const changed = new Set([...names(moved), ...conflicts]);
    const status = new Map(names(now).map((x, i, l) => [l[i + 1], x]).filter((_, i) => i % 2 === 0)); // 路径 → 落点到分支的差别（A = 落点里没有）
    const mine = new Set([...names(own), ...left.flatMap((c) => c.files || [])]);
    const [born, has] = [new Set(names(added)), new Set(names(there))];
    const stray = [...changed].some((f) => !mine.has(f));
    const landed = (f) => {
      // 两边一样：都有，或都没有而且是分支上自己建了又删的。原来就有、现在两边都没有的，改动可能跟着改名搬走了
      if (!status.has(f)) return has.has(f) || same || born.has(f);
      if (partly.has(f)) return false;
      return same || (!stray && status.get(f) !== 'A' && !touches(changed, f));
    };
    for (const c of left) if (c.files) c.files = c.files.filter((f) => !landed(f));
  }
  left = left.filter((c) => c.unread || tooMany || c.files.length);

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
