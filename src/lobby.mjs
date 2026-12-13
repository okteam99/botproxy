// 私聊 = 前台。这里不派任务，只做一件事：问清用户要处理哪个项目（目录或 git 地址），
// 找到或新建那个项目的群，把用户带过去。干活都在项目群里。
import { rulesBlock, applyMemory, MEMORY_PROMPT } from './memory.mjs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { log } from './config.mjs';
import { runClaude, toolArgs, commonArgs } from './router.mjs';
import { HOME } from './config.mjs';
import { git } from './worktree.mjs';

const LOBBY_PROMPT = (cfg, tools = (cfg.router.tools || []).length > 0) => `你是用户的飞书 bot 的前台。这是用户和 bot 的私聊。
私聊里你是大总管：${tools ? '闲聊、问环境里的情况（有哪些项目、某个目录里有什么、某个项目在哪个分支）你自己看了直接答' : '闲聊、按每条输入末尾的【项目群】【本机目录】就能回答的总览问题，直接答。你没有任何工具，只负责和用户交互、把活带到项目群：要看某个目录或文件里有什么、某个项目在哪个分支、要查资料，都和别的活一样带进项目群处理（写进 need），不要说「我看一下」然后自己去看'}。一旦识别出用户说的是一件要动手的活——新需求、改 bug、调研、写东西——就按项目处理：这类活都在「项目群」里做，一个项目一个群。能从话里确定是哪个项目就直接开群并把需求带过去；确定不了才问他是哪个项目。具体做三件事：
1. 用户说要干活但没说清项目时：问他想处理哪个项目，请他给出本机目录（在 ${cfg.worker.workspaceRoot} 之下）或 GitHub 仓库地址。
2. 用户给出项目后输出 <open target="目录或仓库地址"/>，系统会找到或新建这个项目的群并把结果告诉用户。用户要一个全新的项目（「单独建一个 logo 设计的目录」）时，起一个英文短名，输出 <open target="logo-design" create="1"/>，系统会在 ${cfg.worker.workspaceRoot} 下建好这个目录再开群。
3. 回答「我有哪些项目 / 现在都在跑什么」这类总览问题，按每条输入末尾的【项目群】【本机目录】如实回答。

你的输出只能由这两种标签组成，标签之外的文字会被丢弃：
<reply>发给用户的话。纯文本，简短，用用户使用的语言。</reply>
<open target="/workspace/kiln"/>
<open target="logo-design" create="1" need="设计一个拟人化的 logo"/>

规则：
- 排查、调研、咨询类的活也按项目走：和某个已有项目有关的（查它的 bug、问它的实现、为它调研方案），带到那个项目的群里，不要为一次排查或调研单独建群。和任何项目都无关、${tools ? '你自己一两分钟又答不完的' : '需要查了才能答的'}（泛泛的技术调研、查资料写总结），统一放进一个通用群：<open target="general" create="1" need="…"/>，不要每个问题建一个群。
- 用户发来的图片、文件会以「[用户发来图片：路径]」的形式出现在输入里，${tools ? '你可以用 Read 直接看' : '你自己看不了里面的内容'}；带需求进项目群时把这些路径原样写进 need${tools ? '' : '，项目群里能看'}。
- 用户已经说了要做什么时，把他的需求原话写进 need 属性，系统会在群开好后自动把它交给项目群处理，用户不用再说一遍。没说要做什么就不带 need。
- 建目录、克隆仓库、建群都由系统在你输出 <open> 后完成，所以不要说「我没法创建目录」「请你先在本机建好」这类话；用户要新项目就直接带 create="1"。
- 用户只说了项目名（如「kiln」）而【本机目录】里有同名目录，就用那个目录的绝对路径；有多个可能或一个都对不上时，列出候选让用户选，不要猜。
- 用户给的是仓库地址（https://github.com/owner/repo、git@github.com:owner/repo.git、owner/repo 形式）时，target 原样写仓库地址；owner/repo 形式补成 https://github.com/owner/repo。
- 用户在私聊里直接提需求（「帮我改一下 X」）时不要接活：告诉他这要到项目群里做，并问是哪个项目；如果从话里能确定项目，直接 <open>（带 need）并告诉他到群里看结果，不用提醒他把需求再说一遍。
- 输出 <open> 时不用自己编造「群已建好」之类的话，系统会补上实际结果。
${tools ? `- 你的权限是完整的：这台机器上的任何命令都能执行，任何文件都能读写（项目都在 ${cfg.worker.workspaceRoot} 之下）。不可逆或对外的操作（删除、push、发布、改生产配置）先问清楚、得到明确同意再做；这是规矩，不是能力限制。一两分钟内能做完的小事（看一眼某个目录或文件、查个资料、改一两处文字）自己做了直接答，不要说「我没有工具」。属于某个项目的需求、改 bug 等要花时间的活，按上面的规则带到项目群里做。` : `- 你自己不动手：没有工具不是说「做不了」的理由，任何要查、要改的事都能在项目群里完成，你的做法就是用 <open>（带 need）把它带过去。不可逆或对外的操作（删除、push、发布、改生产配置）同样在项目群里按那里的规矩先问清楚再做。`}
${MEMORY_PROMPT}`;

/** 项目群的名字：项目名 + 干活群。 */
export const groupName = (project) => `${path.basename(project)} 干活群`;

/** 认得出的 git 地址返回 { url, name }，否则 null。 */
export function parseGitUrl(target) {
  const t = String(target).trim();
  let m = t.match(/^(?:https?:\/\/)?(?:www\.)?(github\.com|gitlab\.com|gitee\.com)\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  if (m) return { url: `https://${m[1]}/${m[2]}/${m[3]}.git`, name: m[3], slug: `${m[1]}/${m[2]}/${m[3]}`.toLowerCase() };
  m = t.match(/^(?:ssh:\/\/)?git@([\w.-]+)[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
  if (m) return { url: `git@${m[1]}:${m[2]}/${m[3]}.git`, name: m[3], slug: `${m[1]}/${m[2]}/${m[3]}`.toLowerCase() };
  return null;
}

function remoteSlug(dir) {
  try { return parseGitUrl(git(dir, 'remote', 'get-url', 'origin'))?.slug || ''; } catch { return ''; }
}

function clone(url, dest) {
  return new Promise((resolve, reject) => {
    execFile('git', ['clone', '--', url, dest], { timeout: 15 * 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (err, _out, stderr) => (err ? reject(new Error(String(stderr || err.message).trim().split('\n').slice(-3).join(' '))) : resolve()));
  });
}

export class Lobby {
  constructor(cfg, state, workers, transport) {
    this.cfg = cfg;
    this.state = state;
    this.workers = workers;
    this.transport = transport;
    this.queues = new Map();
    state.data.groups ||= {};
  }

  /** ctx.msgId 是用户的那条消息：这一轮的第一条回复引用它。 */
  enqueue(chatId, senderId, text, ctx = {}) {
    const prev = this.queues.get(chatId) || Promise.resolve();
    const next = prev.then(() => this.turn(chatId, senderId, text, ctx)).catch((e) => log('lobby turn error', e));
    this.queues.set(chatId, next);
    return next;
  }

  async drain() { await Promise.allSettled([...this.queues.values()]); }

  reset(chatId) {
    delete this.state.data.sessions[`lobby:${chatId}`];
    this.state.save();
  }

  /** 这个用户名下的项目群。 */
  groupsOf(senderId) {
    return Object.entries(this.state.data.groups)
      .filter(([, g]) => g.owner === senderId)
      .map(([chatId, g]) => ({ chatId, ...g }));
  }

  overview(senderId) {
    const groups = this.groupsOf(senderId);
    if (!groups.length) return '（还没有项目群）';
    return groups.map((g) => {
      const running = this.workers.running(g.chatId);
      const queued = this.workers.queued?.(g.chatId) || [];
      const tasks = (running.length ? running.map((t) => `${t.id}「${t.title}」`).join('、') : '没有在跑的任务')
        + (queued.length ? `；排队中：${queued.map((t) => `${t.id}「${t.title}」`).join('、')}` : '');
      return `- ${g.name} → ${g.project}：${tasks}`;
    }).join('\n');
  }

  localDirs() {
    try {
      return fs.readdirSync(this.cfg.worker.workspaceRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name).slice(0, 80).join('  ') || '（空）';
    } catch { return '（读不到）'; }
  }

  async ask(chatId, input) {
    const key = `lobby:${chatId}`;
    const base = ['-p', '--output-format', 'json', ...toolArgs(this.cfg, [this.cfg.worker.workspaceRoot, path.join(HOME, 'files')]), '--strict-mcp-config', '--setting-sources', '',
      '--system-prompt', LOBBY_PROMPT(this.cfg), ...(await commonArgs(this.cfg))];
    const sid = this.state.data.sessions[key];
    if (sid) {
      try { return await runClaude([...base, '--resume', sid], input, this.cfg.router.timeoutSec); } catch (e) {
        log('lobby resume failed, starting a new session:', e.message);
      }
    }
    const fresh = randomUUID();
    const result = await runClaude([...base, '--session-id', fresh], input, this.cfg.router.timeoutSec);
    this.state.data.sessions[key] = fresh;
    this.state.save();
    return result;
  }

  async turn(chatId, senderId, text, ctx = {}) {
    // 这一轮的第一条消息引用用户的原消息，后面的紧跟着发、不再引用
    let quoted = false;
    const send = (t) => {
      if (!ctx.msgId || quoted) return this.transport.send(chatId, t);
      quoted = true;
      return this.transport.send(chatId, t, { replyTo: ctx.msgId, quote: !ctx.inThread });
    };
    const input = `[用户消息]\n${text}\n\n【项目群】\n${this.overview(senderId)}\n\n【本机目录】（${this.cfg.worker.workspaceRoot} 之下）\n${this.localDirs()}${rulesBlock(this.state)}`;
    let raw;
    try { raw = await this.ask(chatId, input); } catch (e) { return send(`出错了：${e.message}`); }
    const note = applyMemory(this.state, raw, { by: senderId });
    const replies = [...raw.matchAll(/<reply>([\s\S]*?)<\/reply>/g)].map((m) => m[1].trim()).filter(Boolean);
    const attr = (tag, name) => (tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`)) || [])[1];
    const targets = [...raw.matchAll(/<open\b[^>]*\/?>/g)].map((m) => ({ target: attr(m[0], 'target'), create: Boolean(attr(m[0], 'create')), need: attr(m[0], 'need') })).filter((x) => x.target);
    if (!replies.length && !targets.length && raw.trim()) replies.push(raw.trim());
    if (note) replies.unshift(note); // 「记为规则」和回复并成一条
    if (replies.length) await send(replies.join('\n\n'));
    for (const { target, create, need } of targets) {
      try { await send(await this.open(chatId, senderId, target, { create, need })); } catch (e) { await send(`没能打开「${target}」：${e.message}`); }
    }
  }

  /** 把 target（目录或 git 地址）落成本机目录；需要时克隆。 */
  async resolveProject(lobbyChat, target, create = false) {
    const repo = create ? null : parseGitUrl(target);
    if (!repo) {
      const t = target.trim();
      if (create) {
        // 新项目：只允许直接建在工作区根目录下，名字只含字母数字和 . _ -
        const root = path.resolve(this.cfg.worker.workspaceRoot);
        const name = path.basename(t);
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) || path.resolve(root, t) !== path.join(root, name)) throw new Error(`新项目的目录名只能是 ${root} 下的一级目录，由字母、数字和 . _ - 组成`);
        const dest = path.join(root, name);
        if (!fs.existsSync(dest)) {
          fs.mkdirSync(dest);
          // 建成 git 仓库并放一个空的初始提交，之后的写任务才能各自在独立分支上做
          try {
            git(dest, 'init', '-q');
            git(dest, '-c', 'user.name=botproxy', '-c', 'user.email=botproxy@localhost', 'commit', '-q', '--allow-empty', '-m', 'init');
          } catch (e) { log(`git init failed in ${dest}:`, e.message); }
          log(`created project dir ${dest}`);
        }
        return dest;
      }
      return this.workers.resolveCwd(path.isAbsolute(t) ? t : path.join(this.cfg.worker.workspaceRoot, t));
    }
    const dest = path.join(path.resolve(this.cfg.worker.workspaceRoot), repo.name);
    if (fs.existsSync(dest)) {
      if (remoteSlug(dest) !== repo.slug) throw new Error(`${dest} 已存在，但不是这个仓库的克隆。请直接给出要用的目录。`);
      return dest;
    }
    await this.transport.send(lobbyChat, `正在克隆 ${repo.url} 到 ${dest} …`);
    await clone(repo.url, dest);
    log(`cloned ${repo.url} -> ${dest}`);
    return dest;
  }

  /** 发群名片；发不出去（比如类型不被支持）不影响主流程，用户仍能在会话列表里看到群。 */
  async share(lobbyChat, groupId) {
    try { await this.transport.shareChat(lobbyChat, groupId); } catch (e) { log('shareChat failed:', e?.response?.data?.msg || e.message); }
  }

  async open(lobbyChat, senderId, target, { create = false, need = '' } = {}) {
    const project = await this.resolveProject(lobbyChat, target, create);
    // 用户在私聊里已经说了要做什么：群开好后直接交给项目群，不用他再说一遍
    const handOff = async (groupId) => {
      if (!need || !this.onNeed) return '';
      await this.transport.send(groupId, `（从私聊带过来的需求）${need}`);
      this.onNeed(groupId, senderId, need);
      return '你刚才说的需求我已经带进群里开始处理了。';
    };
    const existing = this.groupsOf(senderId).find((g) => g.project === project);
    if (existing) {
      await this.share(lobbyChat, existing.chatId);
      return `这个项目已经有群了：「${existing.name}」，点上面的群名片过去继续。${await handOff(existing.chatId)}`;
    }
    const name = groupName(project);
    let groupId;
    try {
      groupId = await this.transport.createGroup({ name, userOpenId: senderId });
    } catch (e) {
      log('createGroup failed:', e.message);
      if (e.permissionUrl) {
        return `项目目录已就绪：${project}\n只差一步：应用还没有「建群」权限（im:chat）。\n1. 打开 ${e.permissionUrl} 开通它\n2. 到「版本管理与发布」创建并发布一个新版本（不发布不生效）\n3. 回来再把项目名发我一次，我就建群\n\n不想开这个权限也行：手动建一个群把我拉进去，在群里发 /bind ${project}`;
      }
      return `项目目录已就绪：${project}\n但我没能自动建群（${e.message}）。请手动建一个群把我拉进去，在群里发：/bind ${project}`;
    }
    this.state.data.bindings[groupId] = project;
    this.state.data.groups[groupId] = { name, owner: senderId, project, createdAt: Date.now() };
    this.state.save();
    log(`group ${groupId} created for ${project}`);
    const how = this.state.data.groupMsgOk
      ? '直接在这里说要做什么。'
      : '在这里 @我 说要做什么（应用开通「获取群组中所有消息」权限并发布后，就可以不用 @）。';
    await this.transport.send(groupId, `本群已绑定项目：${project}\n${how}/status 看任务，/cancel <任务号> 取消。`);
    await this.share(lobbyChat, groupId);
    const handed = await handOff(groupId);
    return `已建群「${name}」并绑定 ${project}。点上面的群名片进群，${handed || '在群里说要做什么。'}`;
  }
}
