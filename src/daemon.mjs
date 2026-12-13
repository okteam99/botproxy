import { spawn } from 'node:child_process';
import { loadConfig, State, log } from './config.mjs';
import { Workers } from './workers.mjs';
import { Router } from './router.mjs';
import { Lobby } from './lobby.mjs';
import { buildDigest, shouldPost } from './digest.mjs';
import { describeApproval } from './router.mjs';

/** 把传输层（飞书 / 本地终端）、router、子任务接在一起。 */
export async function runDaemon(transport, cfg = loadConfig(), { selfPath } = {}) {
  let lastActivity = Date.now();
  const state = new State();
  // 记下每个话题的 id 与最新位置，用来生成「点一下进话题」的链接
  const noteThread = (opts, r) => {
    if (!opts?.replyTo || !r?.threadId) return;
    const th = ((state.data.threads ||= {})[opts.replyTo] ||= { n: 0 });
    th.threadId = r.threadId;
    th.n += 1;
    th.pos = r.threadPos ?? th.n;
  };
  const send = async (chatId, text, opts) => {
    const r = (await transport.send(chatId, text, opts)) || {};
    noteThread(opts, r);
    return r.id;
  };
  const linkOf = (taskId) => {
    const t = state.data.tasks[taskId];
    const th = t?.anchor && (state.data.threads || {})[t.anchor];
    if (!th?.threadId) return '';
    const host = cfg.feishu.domain === 'lark' ? 'applink.larksuite.com' : 'applink.feishu.cn';
    // 两种写法的参数都带上：桌面端和手机端认的不一样
    const q = new URLSearchParams({ openthreadid: th.threadId, openchatid: t.chatId, open_thread_id: th.threadId, open_chat_id: t.chatId, thread_position: String(th.pos) });
    return `https://${host}/client/thread/open?${q}`;
  };
  let router;
  const workers = new Workers(cfg, state,
    (task, result) => { lastActivity = Date.now(); return router.taskDone(task, result); },
    (task, a) => router.approvalRequested(task, a),
    (task, info) => router.progress(task, info));
  workers.listen();
  router = new Router(cfg, state, workers, send);
  const lobby = new Lobby(cfg, state, workers, transport);
  // Pin / 取消 Pin；权限不够时在群里说一次，之后不再尝试
  let pinOff = false;
  router.pinner = async (chatId, messageId, on) => {
    if (pinOff || !transport.pin) return;
    try { await transport.pin(messageId, on); } catch (e) {
      const msg = e?.response?.data?.msg || e.message;
      if (/scope|permission|Access denied/i.test(msg)) {
        pinOff = true;
        if (!state.data.pinWarned) {
          state.data.pinWarned = true; state.save();
          await send(chatId, `想把进行中的任务自动 Pin，但应用缺少权限：${msg}\n在开发者后台开通其中一项并发布新版本后，重启 botproxy 即可。`);
        }
      }
      throw new Error(msg);
    }
  };

  // 任务概况：进行中 / 等用户确认 / 最近完成
  state.data.digests ||= {};
  const digestOf = (chatId) => {
    const last = state.data.digests[chatId];
    return buildDigest({
      tasks: Object.values(state.data.tasks).filter((t) => t.chatId === chatId),
      approvals: workers.pendingApprovals(chatId).map((a) => ({ taskId: a.taskId, asked: a.asked, text: describeApproval(a).slice(0, 80) })),
      since: last?.at || Date.now() - 30 * 60_000,
      linkOf,
    });
  };
  const postDigest = async (chatId, d, opts) => {
    noteThread(opts, await transport.sendPost(chatId, d.title, d.rows, opts));
    state.data.digests[chatId] = { hash: d.hash, at: Date.now(), running: d.running };
    state.save();
  };
  if (cfg.worker.digestMin) {
    setInterval(async () => {
      for (const chatId of Object.keys(state.data.bindings)) {
        try {
          const d = digestOf(chatId);
          const last = state.data.digests[chatId];
          // 新的一批任务刚开始：「▶ …」那几条消息刚发过，这里只记个起点，不重复发
          if ((!last || last.running === 0) && d.running > 0) {
            state.data.digests[chatId] = { hash: d.hash, at: Date.now(), running: d.running };
            state.save();
            continue;
          }
          if (shouldPost(d, state.data.digests[chatId], { everyMin: cfg.worker.digestMin })) await postDigest(chatId, d);
        } catch (e) { log('digest error', e.message); }
      }
    }, 30_000).unref();
  }

  const builtin = async (chatId, text, opts) => {
    const say = (t) => send(chatId, t, opts);
    const [cmd, arg] = text.split(/\s+/);
    if (cmd === '/status') {
      await say(`项目：${state.data.bindings[chatId] || '（未绑定）'}`);
      await postDigest(chatId, digestOf(chatId), opts);
      return true;
    }
    if (cmd === '/bind') {
      await say(arg ? router.bind(chatId, arg) : `当前项目：${state.data.bindings[chatId] || '（未绑定）'}。用法：/bind /workspace/项目目录`);
      return true;
    }
    if (cmd === '/unbind') { await say(router.bind(chatId, '')); return true; }
    if (cmd === '/clean') { await say(workers.cleanWorktree(arg, chatId)); return true; }
    if (cmd === '/approvals') {
      const t = state.data.tasks[arg];
      const list = t && t.chatId === chatId ? (t.approved || []) : null;
      await say(!list ? `找不到任务 ${arg || '（未指定）'}。` : list.length ? `${arg} 期间代你允许的操作：\n` + list.map((x, i) => `${i + 1}. ${x}`).join('\n') : `${arg} 没有需要确认的操作。`);
      return true;
    }
    if (cmd === '/new') {
      router.reset(chatId);
      await say('已开始新的对话（正在运行的任务不受影响）。');
      return true;
    }
    if (cmd === '/cancel') {
      await say(workers.cancel(arg, chatId) ? `已取消 ${arg}` : `${arg || '（未指定）'} 不在运行。`);
      return true;
    }
    return false;
  };

  const onMessage = async ({ chatId, senderId, text, trusted, chatType, mentioned, rootId, parentId, messageId, inThread, threadTask, replyToNotice }) => {
    try {
      lastActivity = Date.now();
      if (chatType === 'group' && !mentioned) {
        // 没 @ 的群消息只有应用开通了「获取群组中所有消息」才会送到。
        // 绑定了项目的群里每句话都算对 bot 说的；别的群里不 @ 就不理。
        if (!state.data.bindings[chatId]) return;
        if (!state.data.groupMsgOk) { state.data.groupMsgOk = true; state.save(); }
      }
      const allowed = cfg.feishu.allowedOpenIds;
      if (!trusted && !allowed.includes(senderId)) {
        log(`rejected message from ${senderId}`);
        if (allowed.length === 0) {
          await send(chatId, `这个 bot 还没有设置允许的用户。\n你的 open_id：${senderId}\n把它加进配置文件的 feishu.allowedOpenIds 后重启 botproxy。`);
        }
        return;
      }
      log(`message chat=${chatId} len=${text.length}`);
      if (chatType === 'p2p') {
        // 私聊是前台：不派任务，只负责把用户带到项目群
        if (text === '/new') { lobby.reset(chatId); await send(chatId, '好的，重新开始。你想处理哪个项目？给我目录或 GitHub 地址。'); return; }
        if (text === '/status') { await send(chatId, lobby.overview(senderId)); return; }
        await lobby.enqueue(chatId, senderId, text);
        return;
      }
      // 这句话是不是针对某个任务说的：
      //   回复了主聊天流里 @ 他的那条通知（或回在通知下面的话题里）→ 等于在任务的话题里回复
      //   直接在任务的话题里说
      const tasks = state.data.tasks;
      const latestIn = (first) => first && Object.values(tasks).filter((t) => t.chatId === chatId && t.anchor && t.anchor === first.anchor).pop() || first;
      const notices = state.data.notices || {};
      const noticeId = replyToNotice || (notices[parentId] ? parentId : notices[rootId] ? rootId : null);
      let task = null;
      let via = '';
      if (noticeId && tasks[notices[noticeId]]) { task = latestIn(tasks[notices[noticeId]]); via = 'notice'; }
      else if (threadTask && tasks[threadTask]) { task = latestIn(tasks[threadTask]); via = 'thread'; }
      else if (rootId && tasks[(state.data.anchors || {})[rootId]]) { task = latestIn(tasks[state.data.anchors[rootId]]); via = 'thread'; }
      if (task && task.chatId !== chatId) task = null;
      // 用户开口了：这个任务里等他回复的事算有了答复
      if (task) {
        for (const t of Object.values(tasks)) if (t.chatId === chatId && t.anchor === task.anchor) delete t.waiting;
      }
      const replyTo = (via === 'thread' ? task?.anchor : null) || (inThread ? rootId : undefined) || undefined;
      if (text.startsWith('/') && await builtin(chatId, text, { replyTo })) return;
      if (task && via === 'notice') {
        // 在话题里留一句，记录保持完整
        const name = (transport.userName && await transport.userName(chatId, senderId).catch(() => '')) || '用户';
        if (task.anchor) await send(chatId, `收到 ${name} 的回复：${text}`, { replyTo: task.anchor });
        await router.enqueue(chatId, `[用户回复了任务 ${task.id}「${task.title}」的通知]\n${text}`, { taskId: task.id, kind: 'notice', userMsgId: messageId, userInThread: inThread, senderId });
      } else if (task) {
        await router.enqueue(chatId, `[用户在任务 ${task.id}「${task.title}」的话题里说]\n${text}`, { taskId: task.id, kind: 'thread', senderId });
      }
      else await router.enqueue(chatId, `[用户消息]\n${text}`, { replyTo, senderId });
    } catch (e) {
      log('onMessage error', e);
    }
  };

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log(`stopping (in-flight turns: ${router.inflight})`);
    // 先把正在进行的对话轮次做完（最多等 90 秒），期间新到的消息落盘、重启后处理
    await Promise.race([Promise.all([router.drain(), lobby.drain()]), new Promise((r) => setTimeout(r, 90_000))]);
    workers.killAll();
    state.save();
    log('stopped');
    setTimeout(() => process.exit(0), 200);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  // 自动升级：只在空闲时做（没有任务在跑、没有等确认的请求、最近两分钟没有对话），
  // 交给一个独立的进程去更新并重启，这样重启后跑的是新代码。
  if (selfPath && cfg.autoUpdate.enabled) {
    setInterval(() => {
      const idle = workers.running().length === 0 && workers.approvals.size === 0 && router.inflight === 0 && Date.now() - lastActivity > 120_000;
      if (!idle) return;
      const child = spawn(process.execPath, [selfPath, 'update', '--quiet'], { detached: true, stdio: 'ignore' });
      child.on('error', (e) => log('auto-update spawn failed', e.message));
      child.unref();
    }, Math.max(1, cfg.autoUpdate.intervalMin) * 60_000).unref();
  }

  await transport.start(onMessage);
  await router.recover();
  log(`botproxy running (${transport.name})`);
}
