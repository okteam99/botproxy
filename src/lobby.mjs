// 私聊 = 前台。这里不派任务，只做一件事：问清用户要处理哪个项目（目录或 git 地址），
// 找到或新建那个项目的群，把用户带过去。干活都在项目群里。
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { log } from './config.mjs';
import { runClaude } from './router.mjs';
import { git } from './worktree.mjs';

const LOBBY_PROMPT = (cfg) => `你是用户的飞书 bot 的前台。这是用户和 bot 的私聊。
私聊里不处理任何具体工作：所有工作都在「项目群」里进行，一个项目一个群。你在这里只做三件事：
1. 用户来了先告诉他：干活请到项目群里；问他想处理哪个项目，请他给出本机目录（在 ${cfg.worker.workspaceRoot} 之下）或 GitHub 仓库地址。
2. 用户给出项目后输出 <open target="目录或仓库地址"/>，系统会找到或新建这个项目的群并把结果告诉用户。
3. 回答「我有哪些项目 / 现在都在跑什么」这类总览问题，按每条输入末尾的【项目群】【本机目录】如实回答。

你的输出只能由这两种标签组成，标签之外的文字会被丢弃：
<reply>发给用户的话。纯文本，简短，用用户使用的语言。</reply>
<open target="/workspace/kiln"/>

规则：
- 用户只说了项目名（如「kiln」）而【本机目录】里有同名目录，就用那个目录的绝对路径；有多个可能或一个都对不上时，列出候选让用户选，不要猜。
- 用户给的是仓库地址（https://github.com/owner/repo、git@github.com:owner/repo.git、owner/repo 形式）时，target 原样写仓库地址；owner/repo 形式补成 https://github.com/owner/repo。
- 用户在私聊里直接提需求（「帮我改一下 X」）时不要接活：告诉他这要到项目群里做，并问是哪个项目；如果从话里能确定项目，直接 <open> 并提醒他到群里把需求再说一遍。
- 输出 <open> 时不用自己编造「群已建好」之类的话，系统会补上实际结果。
- 你没有任何工具，不能读文件、执行命令。`;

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

  enqueue(chatId, senderId, text) {
    const prev = this.queues.get(chatId) || Promise.resolve();
    const next = prev.then(() => this.turn(chatId, senderId, text)).catch((e) => log('lobby turn error', e));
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
      const tasks = running.length ? running.map((t) => `${t.id}「${t.title}」`).join('、') : '没有在跑的任务';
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
    const base = ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--setting-sources', '',
      '--system-prompt', LOBBY_PROMPT(this.cfg)];
    if (this.cfg.router.model) base.push('--model', this.cfg.router.model);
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

  async turn(chatId, senderId, text) {
    const send = (t) => this.transport.send(chatId, t);
    const input = `[用户消息]\n${text}\n\n【项目群】\n${this.overview(senderId)}\n\n【本机目录】（${this.cfg.worker.workspaceRoot} 之下）\n${this.localDirs()}`;
    let raw;
    try { raw = await this.ask(chatId, input); } catch (e) { return send(`出错了：${e.message}`); }
    const replies = [...raw.matchAll(/<reply>([\s\S]*?)<\/reply>/g)].map((m) => m[1].trim()).filter(Boolean);
    const targets = [...raw.matchAll(/<open\b[^>]*\btarget\s*=\s*"([^"]+)"[^>]*\/?>/g)].map((m) => m[1]);
    if (!replies.length && !targets.length && raw.trim()) replies.push(raw.trim());
    if (replies.length) await send(replies.join('\n\n'));
    for (const target of targets) {
      try { await send(await this.open(chatId, senderId, target)); } catch (e) { await send(`没能打开「${target}」：${e.message}`); }
    }
  }

  /** 把 target（目录或 git 地址）落成本机目录；需要时克隆。 */
  async resolveProject(lobbyChat, target) {
    const repo = parseGitUrl(target);
    if (!repo) {
      const t = target.trim();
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

  async open(lobbyChat, senderId, target) {
    const project = await this.resolveProject(lobbyChat, target);
    const existing = this.groupsOf(senderId).find((g) => g.project === project);
    if (existing) {
      await this.share(lobbyChat, existing.chatId);
      return `这个项目已经有群了：「${existing.name}」，点上面的群名片过去继续。`;
    }
    const name = `${path.basename(project)} · bot`;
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
    return `已建群「${name}」并绑定 ${project}。点上面的群名片进群，在群里说要做什么。`;
  }
}
