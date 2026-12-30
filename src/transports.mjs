import readline from 'node:readline';
import { chunkText } from './parse.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { log, HOME } from './config.mjs';
import { safeLarkLogger } from './redact.mjs';

/** 用户发来的图片和文件存在这里，大总管和子任务按路径读。 */
export const FILES_DIR = path.join(HOME, 'files');

/** 飞书上传文件的上限：30MB，恰好等于时允许。 */
export const MAX_FILE_BYTES = 30 * 1024 * 1024;

const FILE_TYPES = new Map(Object.entries({ pdf: 'pdf', doc: 'doc', docx: 'doc', xls: 'xls', xlsx: 'xls', ppt: 'ppt', pptx: 'ppt', mp4: 'mp4', opus: 'opus' }));

/** 按扩展名决定上传时的 file_type 和发消息时的 msg_type。两者必须对得上（mp4 → media，opus → audio），否则飞书报 230055。 */
export function fileKind(file) {
  const ext = path.extname(String(file)).slice(1).toLowerCase();
  const fileType = FILE_TYPES.get(ext) || 'stream';
  return { fileType, msgType: fileType === 'mp4' ? 'media' : fileType === 'opus' ? 'audio' : 'file' };
}

/**
 * 上传前检查并打开文件，返回读取流；不合适的抛出能直接给用户看的原因。
 * 先同步打开再建流：打不开时在这里就报错，不会变成流上没人接的 error 事件（那会让整个进程退出）。
 */
function openForUpload(file) {
  let st;
  try { st = fs.statSync(file); } catch (e) {
    throw new Error(['ENOENT', 'ENOTDIR'].includes(e.code) ? '文件不存在' : `读不了这个文件（${e.code || e.message}）`);
  }
  if (!st.isFile()) throw new Error(st.isDirectory() ? '这是一个目录，不是普通文件' : '这不是普通文件');
  if (!st.size) throw new Error('这是空文件，飞书不接收');
  if (st.size > MAX_FILE_BYTES) throw new Error(`文件超过 30MB 的上限（实际 ${st.size} 字节）`);
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) { throw new Error(`读不了这个文件（${e.code || e.message}）`); }
  // 只读检查时的那么多字节：上传长度由此定死，之后文件被删或被追加都不影响。变短了凑不够长度，飞书会一直等，所以当成读取出错
  const stream = fs.createReadStream(file, { fd, start: 0, end: st.size - 1 });
  stream.path = file; // 用 fd 建的流不带路径，SDK 要靠它填上传表单里的文件名
  stream.on('end', () => { if (stream.bytesRead < st.size) stream.destroy(new Error('文件在读取过程中变短了')); });
  return stream;
}

/**
 * 检查并打开本机文件，交给 send(读取流) 上传，返回飞书给的编号；没成功时抛出能直接给用户看的原因。
 * 读取流的错误从头到尾都有人接，并且一出错就算失败，不等 SDK：它要先换 token 才开始读流，流断了也不保证会返回。
 */
async function uploadLocal(file, what, send) {
  const stream = openForUpload(file);
  const broken = new Promise((_, reject) => stream.on('error', (e) => reject(new Error(`读取${what}时出错（${e.code || e.message}）`))));
  try {
    const key = await Promise.race([broken, send(stream)]);
    if (!key) throw new Error(`飞书没有返回${what}编号`);
    return key;
  } catch (e) {
    const msg = e?.response?.data?.msg || e.message;
    log(`upload ${what} failed:`, msg);
    throw new Error(/scope|permission|Access denied/i.test(msg) ? `应用缺少上传${what}的权限（im:resource），开通并发布新版本后再试。${msg}` : `上传失败：${msg}`);
  } finally { stream.destroy(); }
}

/** 本地终端：不连飞书，用来验证 router 与子任务。 */
let groupSeq = 0;
let msgSeq = 0;

export function consoleTransport() {
  let lastMention;
  const botMsgs = [];
  return {
    name: 'console',
    async start(onMessage) {
      const rl = readline.createInterface({ input: process.stdin });
      console.log('botproxy 本地对话（Ctrl-D 退出）。/status /bind <目录> /unbind /new /cancel <id> /clean <id> 可用。');
      // 模拟多个会话：「@私聊 文字」发到私聊，「@<群号> 文字」发到那个群，不带前缀沿用上一个会话。
      let current = process.env.BOTPROXY_CHAT || 'console';
      rl.on('line', (line) => {
        let text = line.trim();
        const m = text.match(/^@(\S+)\s+([\s\S]+)$/);
        if (m) { current = m[1] === '私聊' ? 'p2p' : m[1]; text = m[2]; }
        // 「#任务号 文字」= 在那个任务的话题里说话；「^m7 文字」= 回复 m7 那条通知
        const th = text.match(/^#(\S+)\s+([\s\S]+)$/);
        if (th) text = th[2];
        // 「^ 文字」= 回复最近一条 @ 你的通知
        // 「~文字」= 以另一个人（不是 owner）的身份说话
        // 「%文字」= 别的机器人（报警机器人）在这个会话里发了一条消息：不触发事件，只能被定时拉到
        if (text.startsWith('%')) { botMsgs.push({ chatId: current, text: text.slice(1).trim(), at: Date.now(), id: `b${++msgSeq}` }); return; }
        const asGuest = text.startsWith('~');
        if (asGuest) text = text.slice(1).trim();
        // 「!OK」= 给最近一条 @ 你的通知点表情
        const re = text.match(/^!(\w+)$/);
        if (re) { onMessage({ reaction: re[1], parentId: lastMention, senderId: 'local', trusted: true }); return; }
        const rp = text.match(/^\^(m\d+)?\s+([\s\S]+)$/);
        if (rp) { text = rp[2]; rp[1] ||= lastMention; }
        if (text) onMessage({ chatId: current, chatType: current === 'p2p' ? 'p2p' : 'group', mentioned: true, threadTask: th ? th[1] : undefined, parentId: rp ? rp[1] : undefined, messageId: `u${++msgSeq}`, senderId: asGuest ? 'guest1' : 'local', text, trusted: !asGuest, mentions: /小王/.test(text) ? [{ id: 'guest1', name: '小王' }] : [] });
      });
      rl.on('close', () => process.emit('SIGTERM'));
    },
    async send(chatId, text, opts = {}) {
      const id = `m${++msgSeq}`;
      console.log(`\n🤖 [${chatId}${opts.replyTo ? (opts.quote ? ` ↩回复 ${opts.replyTo}` : ` ↳话题 ${opts.replyTo}`) : ''}] (${id}) ${opts.mention ? '@你 ' : ''}${text}\n`);
      if (opts.mention) lastMention = id;
      return { id, threadId: opts.replyTo && !opts.quote ? `omt_${opts.replyTo}` : undefined };
    },
    async listChats() { return [{ id: 'g8', name: 'AON 线上报警' }, { id: 'g1', name: 'demo 干活群' }]; },
    async botMessages(chatId, sinceMs) { return botMsgs.filter((m) => m.chatId === chatId && m.at > sinceMs); },
    async history() { return [{ who: '小王', text: '线上 add 接口算出来不对，1+2 返回 -1', at: Date.now() - 600_000, id: 'h1' }, { who: '小王', text: '是 botproxy-smoke 那个项目', at: Date.now() - 540_000, id: 'h2' }]; },
    async sendImage(chatId, file, opts = {}) { console.log(`\n🤖 [${chatId}${opts.replyTo ? (opts.quote ? ` ↩回复 ${opts.replyTo}` : ` ↳话题 ${opts.replyTo}`) : ''}] 〔图片：${file}〕\n`); return { id: `m${++msgSeq}` }; },
    async sendFile(chatId, file, opts = {}) { console.log(`\n🤖 [${chatId}${opts.replyTo ? (opts.quote ? ` ↩回复 ${opts.replyTo}` : ` ↳话题 ${opts.replyTo}`) : ''}] 〔文件：${file}〕\n`); return { id: `m${++msgSeq}` }; },
    async react(messageId, emoji) { console.log(`\n（给 ${messageId} 点了表情 ${emoji}）\n`); return 'r1'; },
    async unreact(messageId) { console.log(`\n（撤掉了 ${messageId} 上的表情）\n`); },
    async disbandGroup(chatId) { console.log(`\n（群 ${chatId} 已解散）\n`); },
    async renameGroup(chatId, name) { console.log(`\n（群 ${chatId} 改名为「${name}」）\n`); },
    async pin(messageId, on) { console.log(`\n（${on ? '📌 Pin' : '取消 Pin'} ${messageId}）\n`); },
    async userName(chatId, id) { return id === 'guest1' ? '小王' : 'Liam'; },
    async sendPost(chatId, title, rows, opts = {}) {
      const body = rows.map((r) => r.map((x) => (x.href ? `[${x.text}](${x.href})` : x.text)).join('')).join('\n');
      return this.send(chatId, `${title}\n${body}`, opts);
    },
    async shareChat(toChatId, groupId) {
      console.log(`\n🤖 [${toChatId}] 〔群名片：${groupId}，点击进入〕\n`);
    },
    async createGroup({ name }) {
      const id = `g${++groupSeq}`;
      console.log(`\n（已建群 ${id}「${name}」，用「@${id} 文字」在群里说话）\n`);
      return id;
    },
  };
}

/** 卡片等认不出结构的消息：把里面所有的文字段拼出来。 */
function looseText(node, out = []) {
  if (typeof node === 'string') { if (node.trim()) out.push(node.trim()); }
  else if (Array.isArray(node)) node.forEach((x) => looseText(x, out));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'string') { if (['text', 'content', 'title', 'href', 'url'].includes(k) && v.trim()) out.push(v.trim()); }
      else looseText(v, out);
    }
  }
  return out;
}

/** 取出文字和附件。返回 { text, files: [{ type: 'image' | 'file', key, name }] }；认不出的消息类型返回 null。 */
/**
 * 卡片消息（interactive）：报警、通知多是卡片。收到的内容有两种样子——飞书转成的简化结构（title + elements 二维数组），
 * 或卡片原始 JSON（header / elements / body.elements，文字在 text.content、content 里）。不认结构，顺着走一遍把文字、链接、图片都取出来。
 */
function cardContent(card) {
  const lines = []; const files = [];
  const TEXT = new Set(['title', 'subtitle', 'text', 'content', 'plain_text', 'lark_md']);
  const walk = (node, row) => {
    if (node == null) return;
    if (Array.isArray(node)) {
      // 一行里的若干片段（简化结构的内层数组）拼成一行，其余各占一行
      const inline = node.length && node.every((x) => x && typeof x === 'object' && !Array.isArray(x) && typeof x.tag === 'string' && (typeof x.text === 'string' || x.href));
      if (inline) { const r = []; for (const x of node) walk(x, r); if (r.join('').trim()) lines.push(r.join('')); return; }
      for (const x of node) walk(x, row);
      return;
    }
    if (typeof node !== 'object') return;
    const key = node.image_key || node.img_key;
    if (key && (node.tag === 'img' || node.tag === 'image')) files.push({ type: 'image', key });
    const out = row || lines;
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'string') {
        if (TEXT.has(k) && v.trim() && v !== node.tag) out.push(v);
        else if ((k === 'href' || k === 'url') && /^https?:/.test(v)) out.push(node.text ? `（${v}）` : v);
      } else if (v && typeof v === 'object') walk(v, row);
    }
  };
  walk(card);
  const text = lines.map((l) => l.trim()).filter(Boolean).join('\n').slice(0, 8000);
  return text || files.length ? { text: text ? `[卡片消息]\n${text}` : '[卡片消息]', files } : null;
}

export function extractContent(message) {
  let content;
  try { content = JSON.parse(message.content); } catch { return null; }
  if (message.message_type === 'text') return { text: content.text || '', files: [] };
  if (message.message_type === 'image') return { text: '', files: [{ type: 'image', key: content.image_key }] };
  if (message.message_type === 'file') return { text: '', files: [{ type: 'file', key: content.file_key, name: content.file_name }] };
  if (message.message_type === 'post') {
    // 富文本：取出所有文字段和图片
    const body = content.content ? content : Object.values(content)[0] || {};
    const files = [];
    const lines = (body.content || []).map((row) => row.map((el) => {
      if (el.tag === 'img' && el.image_key) { files.push({ type: 'image', key: el.image_key }); return ''; }
      return el.text || el.href || '';
    }).join(''));
    return { text: [body.title, ...lines].filter(Boolean).join('\n'), files };
  }
  if (message.message_type === 'interactive') return cardContent(content);
  return null;
}

const MAGIC = [['.png', [0x89, 0x50, 0x4e, 0x47]], ['.jpg', [0xff, 0xd8, 0xff]], ['.gif', [0x47, 0x49, 0x46]], ['.webp', [0x52, 0x49, 0x46, 0x46]], ['.pdf', [0x25, 0x50, 0x44, 0x46]]];
/** 按文件头认出图片类型，给文件补上扩展名（模型按扩展名决定怎么读）。 */
function withExt(file) {
  const head = Buffer.alloc(8);
  const fd = fs.openSync(file, 'r'); fs.readSync(fd, head, 0, 8, 0); fs.closeSync(fd);
  const hit = MAGIC.find(([, sig]) => sig.every((b, i) => head[i] === b));
  if (!hit || file.endsWith(hit[0])) return file;
  fs.renameSync(file, file + hit[0]);
  return file + hit[0];
}

/** 飞书长连接：本机主动连出去，不需要公网地址。 */
export async function feishuTransport(cfg, lark) {
  lark ||= await import('@larksuiteoapi/node-sdk'); // 测试时可以传入假的 SDK
  const { appId, appSecret } = cfg.feishu;
  if (!appId || !appSecret) throw new Error('缺少飞书 appId / appSecret：先 `botproxy init` 再编辑配置文件');
  if (!['feishu', 'lark'].includes(cfg.feishu.domain)) throw new Error(`feishu.domain 只能是 feishu 或 lark：${cfg.feishu.domain}`);
  const domain = cfg.feishu.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
  const logger = safeLarkLogger({ secrets: [appSecret] }); // SDK 默认日志器会把带 app_secret 的 AxiosError 原样打印
  const client = new lark.Client({ appId, appSecret, domain, logger });
  let botId;
  const seen = new Set();
  const startedAt = Date.now();
  let loggedThreadKeys = false;
  const names = new Map(); // chatId -> Map(open_id -> 显示名)
  /** 消息文字里 @ 人的占位符去掉（@ 了谁另外传）。 */
  const clean = (text) => text.replace(/@_user_\d+/g, '').replace(/@_all/g, '').trim();
  /** 把消息里的图片和文件下载到本机，返回接在文字后面的几行说明（每行以换行开头），大总管按路径去读。 */
  const fetchFiles = async (messageId, files) => {
    let out = '';
    for (const [i, f] of files.entries()) {
      try {
        fs.mkdirSync(FILES_DIR, { recursive: true });
        const safe = f.name ? `-${path.basename(f.name).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(-80)}` : '';
        let dest = path.join(FILES_DIR, `${messageId}-${i}${safe}`);
        const res = await client.im.v1.messageResource.get({ path: { message_id: messageId, file_key: f.key }, params: { type: f.type } });
        await res.writeFile(dest);
        dest = withExt(dest);
        out += `\n[用户发来${f.type === 'image' ? '图片' : '文件'}：${dest}]`;
      } catch (e) {
        log('download attachment failed:', e?.response?.data?.msg || e.message);
        out += `\n[用户发来一${f.type === 'image' ? '张图片' : '个文件'}，但下载失败：${e?.response?.data?.msg || e.message}]`;
      }
    }
    return out;
  };

  return {
    name: 'feishu',
    async start(onMessage) {
      const dispatcher = new lark.EventDispatcher({}).register({
        // 用户给消息点表情（需要在后台订阅这个事件）。事件里没有会话 id，由守护进程按消息 id 对回任务
        'im.message.reaction.created_v1': async (data) => {
          log(`reaction event: ${data?.reaction_type?.emoji_type} on ${data?.message_id} by ${data?.operator_type}`);
          const emoji = data?.reaction_type?.emoji_type;
          const senderId = data?.user_id?.open_id;
          if (!emoji || !senderId || data.operator_type !== 'user' || !data.message_id) return;
          setImmediate(() => onMessage({ reaction: emoji, parentId: data.message_id, senderId }));
        },
        // 消息被撤回（需要在后台订阅这个事件）：还没开始处理的就不处理了。没订阅时，等待结束前的核对（messageState）同样能发现撤回
        'im.message.recalled_v1': async (data) => {
          if (!data?.message_id) return;
          log(`recall event: ${data.message_id} by ${data.recall_type}`);
          setImmediate(() => onMessage({ recalled: true, messageId: data.message_id, chatId: data.chat_id }));
        },
        'im.message.receive_v1': async (data) => {
          // 飞书 3 秒内没收到确认会重发：这里立即返回，处理放到后面。
          const { message, sender } = data;
          if (!message || seen.has(message.message_id)) return;
          seen.add(message.message_id);
          if (seen.size > 2000) seen.delete(seen.values().next().value);
          // 进程停着的时候积压的旧消息不处理
          if (Number(message.create_time) < startedAt - 60_000) return;
          if (sender?.sender_type !== 'user') return;
          const isGroup = message.chat_type !== 'p2p';
          // bot 自己的 open_id：用来分清「@ 的是我」还是「@ 的是别人」；取不到时退回「有 @ 就算」
          if (botId === undefined) {
            botId = null;
            try { botId = (await client.request({ method: 'GET', url: '/open-apis/bot/v3/info' }))?.bot?.open_id || null; } catch (e) { log('get bot info failed:', e?.response?.data?.msg || e.message); }
          }
          const all = (message.mentions || []).map((m) => ({ id: m.id?.open_id || '', name: m.name || '' }));
          const others = botId ? all.filter((m) => m.id !== botId) : all;
          const mentioned = botId ? all.some((m) => m.id === botId) : all.length > 0;
          const got = extractContent(message);
          if (got === null) {
            setImmediate(() => this.send(message.chat_id, '这种消息我还看不了：目前支持文字、图片、文件、图文混排和卡片。').catch(() => {}));
            return;
          }
          let text = clean(got.text);
          // 只 @ 了 bot、没说话：也要响应（让它看上下文判断要做什么）
          if (!text && !got.files.length && mentioned) text = '（只 @ 了你，没有说别的。看引用的消息和群里最近的聊天记录，判断大家想让你做什么，然后去做或回答）';
          if (!text && !got.files.length) return;
          setImmediate(async () => {
            // 图片和文件先下载到本机，把路径告诉大总管
            text = (text + await fetchFiles(message.message_id, got.files)).trim();
            // 这条消息是「回复 / 引用」另一条消息：把被引用的内容取回来，「看这个」才知道看的是什么
            let quoted;
            if (message.parent_id) {
              try {
                const res = await client.im.v1.message.get({ path: { message_id: message.parent_id } });
                const item = res?.data?.items?.[0];
                if (item && item.sender?.sender_type !== 'app') {
                  const got2 = extractContent({ message_type: item.msg_type, content: item.body?.content });
                  let q = got2 ? got2.text : '';
                  if (!q) { try { q = looseText(JSON.parse(item.body?.content || '{}')).join('\n'); } catch { /* 不是 JSON */ } }
                  for (const [i, f] of (got2?.files || []).entries()) {
                    try {
                      fs.mkdirSync(FILES_DIR, { recursive: true });
                      let dest = path.join(FILES_DIR, `${message.parent_id}-${i}`);
                      const r = await client.im.v1.messageResource.get({ path: { message_id: message.parent_id, file_key: f.key }, params: { type: f.type } });
                      await r.writeFile(dest);
                      q += `\n[图片 / 文件：${withExt(dest)}]`;
                    } catch (e) { log('download quoted attachment failed:', e?.response?.data?.msg || e.message); }
                  }
                  quoted = q.trim().slice(0, 6000) || undefined;
                }
              } catch (e) { log('fetch quoted message failed:', e?.response?.data?.msg || e.message); }
            }
            onMessage({
            quoted,
            chatId: message.chat_id,
            chatType: isGroup ? 'group' : 'p2p',
            mentioned,
            mentions: others,
            rootId: message.root_id || undefined,
            parentId: message.parent_id || undefined,
            messageId: message.message_id,
            inThread: Boolean(message.thread_id),
            senderId: sender.sender_id?.open_id || '',
            text,
            });
          });
        },
      });
      const ws = new lark.WSClient({ appId, appSecret, domain, logger, loggerLevel: lark.LoggerLevel.info });
      await ws.start({ eventDispatcher: dispatcher });
      log(`${cfg.feishu.domain} long connection started`);
    },
    /** 建一个项目群：bot 是群主，把用户拉进来。需要应用有 im:chat 权限。 */
    async createGroup({ name, userOpenId, userOpenIds }) {
      let res;
      try {
        res = await client.im.v1.chat.create({
          params: { user_id_type: 'open_id' },
          data: { name, user_id_list: userOpenIds || [userOpenId], chat_mode: 'group', chat_type: 'private' },
        });
      } catch (e) {
        const d = e?.response?.data || {};
        const err = new Error(d.msg || e.message);
        if (d.code === 99991672 || /scopes? is required/i.test(d.msg || '')) {
          // 缺权限：给出能直接开通的后台链接
          const host = cfg.feishu.domain === 'lark' ? 'open.larksuite.com' : 'open.feishu.cn';
          err.permissionUrl = d.helps?.[0]?.url || d.error?.helps?.[0]?.url
            || `https://${host}/app/${appId}/auth?q=im:chat&op_from=openapi&token_type=tenant`;
        }
        throw err;
      }
      if (!res?.data?.chat_id) throw new Error(res?.msg || '飞书没有返回群号');
      return res.data.chat_id;
    },
    /** 在 toChatId 里发一张群名片，用户点一下就进群。 */
    async shareChat(toChatId, groupId) {
      await client.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: toChatId, msg_type: 'share_chat', content: JSON.stringify({ chat_id: groupId }) },
      });
    },
    /**
     * 发文字消息，返回第一条的 { id, threadId, threadPos }，msgs 是发出去的每一条 { id, text }（点表情时按它对回）。
     * opts.replyTo：回在这条消息的话题下；opts.quote：改为普通的引用回复（不进话题）；opts.mention：开头 @ 这个 open_id。
     * opts.threadOnly：只允许发到指定话题，锚点失效时也不改发主聊天流。
     * 引用回复时文字太长分成几条，只有第一条带引用，后面的直接跟在主聊天流里。
     */
    async send(chatId, text, opts = {}) {
      if (opts.threadOnly && (!opts.replyTo || opts.quote)) return {};
      let first, last;
      const parts = chunkText(text);
      const sent = [];
      for (let i = 0; i < parts.length; i++) {
        const body = (i === 0 && opts.mention ? `<at user_id="${opts.mention}"></at> ` : '') + parts[i];
        const r = await this.deliver(chatId, 'text', JSON.stringify({ text: body }), opts.quote && i > 0 ? undefined : opts.replyTo, opts.quote, { threadOnly: opts.threadOnly });
        first ||= r;
        last = r;
        if (r.id) sent.push({ id: r.id, text: parts[i] });
      }
      if (!sent.length) return first || {};
      // 拆成几条时：话题里的位置取最后一条的，并带上条数，话题计数才不会偏前
      if (first?.id && parts.length > 1) return { ...first, threadPos: last.threadPos ?? first.threadPos, parts: parts.length, msgs: sent };
      return { ...first, msgs: sent };
    },
    /** 发富文本：rows 的每段是 { text, href? }，带 href 的是可点的链接。发不出去时退回纯文字。 */
    async sendPost(chatId, title, rows, opts = {}) {
      const content = rows.map((r) => r.map((x) => (x.href ? { tag: 'a', text: x.text, href: x.href } : { tag: 'text', text: x.text })));
      const r = await this.deliver(chatId, 'post', JSON.stringify({ zh_cn: { title, content } }), opts.replyTo, opts.quote);
      if (r.id) return r;
      return this.send(chatId, `${title}\n${rows.map((row) => row.map((x) => x.text).join('')).join('\n')}`, opts);
    },
    /** Pin / 取消 Pin一条消息。需要应用有 Pin 消息的权限。 */
    /** 我所在的群：[{ id, name }]（最多 200 个）。 */
    async listChats() {
      const out = []; let token;
      for (let i = 0; i < 2; i++) {
        const res = await client.im.v1.chat.list({ params: { page_size: 100, ...(token ? { page_token: token } : {}) } });
        for (const c of res?.data?.items || []) out.push({ id: c.chat_id, name: c.name || '' });
        token = res?.data?.has_more ? res.data.page_token : null;
        if (!token) break;
      }
      return out;
    },
    /**
     * 这个群里 sinceMs 之后、别的机器人发的消息（旧 → 新）：[{ text, at, id }]。
     * 飞书不会把别的机器人（报警、通知机器人）发的消息推送给 bot，要看只能这样定时拉；每拉一次算一次接口调用。
     */
    async botMessages(chatId, sinceMs) {
      const res = await client.im.v1.message.list({ params: { container_id_type: 'chat', container_id: chatId, sort_type: 'ByCreateTimeAsc', start_time: String(Math.floor(sinceMs / 1000)), page_size: 50 } });
      const out = [];
      for (const item of res?.data?.items || []) {
        const at = Number(item.create_time);
        if (item.deleted || !(at > sinceMs)) continue;
        if (item.sender?.sender_type === 'user' || item.sender?.id === appId) continue; // 人发的走事件；自己发的不算
        let text = '';
        const got = extractContent({ message_type: item.msg_type, content: item.body?.content });
        if (got) text = got.text;
        else { try { text = looseText(JSON.parse(item.body?.content || '{}')).join(' '); } catch { /* 不是 JSON */ } }
        text = text.replace(/@_user_\d+/g, '').trim();
        if (text) out.push({ text: text.slice(0, 3000), at, id: item.message_id });
      }
      return out;
    },
    /** 群里最近的 n 条消息（旧 → 新）：[{ who, text, at, id }]。群消息历史需要「获取群组中所有消息」权限。 */
    async history(chatId, n = 30) {
      const res = await client.im.v1.message.list({ params: { container_id_type: 'chat', container_id: chatId, sort_type: 'ByCreateTimeDesc', page_size: Math.min(50, n) } });
      const out = [];
      for (const item of res?.data?.items || []) {
        if (item.deleted) continue;
        let text = '';
        const got = extractContent({ message_type: item.msg_type, content: item.body?.content });
        if (got) text = got.text + (got.files.length ? ` 〔${got.files.length} 个图片或文件〕` : '');
        else { try { text = looseText(JSON.parse(item.body?.content || '{}')).join(' '); } catch { /* 不是 JSON */ } }
        text = text.replace(/@_user_\d+/g, '').trim();
        if (!text) continue;
        const isBot = item.sender?.sender_type === 'app';
        const who = isBot ? 'bot' : (await this.userName(chatId, item.sender?.id).catch(() => '')) || '群成员';
        out.push({ who, text: text.slice(0, 400), at: Number(item.create_time), id: item.message_id });
      }
      return out.reverse();
    },
    /** 发一张本机的图片。需要应用有上传图片的权限（im:resource）。没发出去时抛出原因。 */
    async sendImage(chatId, file, opts = {}) {
      const key = await uploadLocal(file, '图片', async (image) => {
        const up = await client.im.v1.image.create({ data: { image_type: 'message', image } });
        return up?.image_key || up?.data?.image_key;
      });
      return this.deliver(chatId, 'image', JSON.stringify({ image_key: key }), opts.replyTo, opts.quote);
    },
    /** 发一个本机的文件。需要应用有上传文件的权限（im:resource，和发图片同一个）。没发出去时抛出原因。 */
    async sendFile(chatId, file, opts = {}) {
      const { fileType, msgType } = fileKind(file);
      const key = await uploadLocal(file, '文件', async (stream) => {
        const up = await client.im.v1.file.create({ data: { file_type: fileType, file_name: path.basename(file), file: stream } });
        return up?.file_key || up?.data?.file_key;
      });
      return this.deliver(chatId, msgType, JSON.stringify({ file_key: key }), opts.replyTo, opts.quote, { strict: true });
    },
    /** 群里现在有哪些人（open_id 列表）；群已经不存在时返回 null。 */
    async groupMembers(chatId) {
      try {
        const res = await client.im.v1.chatMembers.get({ path: { chat_id: chatId }, params: { member_id_type: 'open_id', page_size: 100 } });
// 响应不完整时宁可报错，也不能当成「群里没人」（那会让调用方把群解散）
        if (res?.code !== 0 || !Array.isArray(res?.data?.items)) throw new Error(`成员列表响应异常：${res?.msg || res?.code}`);
        return res.data.items.map((m) => m.member_id);
      } catch (e) {
        const d = e?.response?.data || {};
        // 群不存在 / bot 已不在群里
        if ([232006, 232011, 232010].includes(d.code) || /not exist|not in (the )?chat|dissolved|disband/i.test(d.msg || '')) return null;
        throw new Error(d.msg || e.message);
      }
    },
    /** 给一条消息点表情。 */
    /** 应用当前已生效的权限名；查不了返回 null。 */
    async scopes() {
      try {
        const r = await client.request({ method: 'GET', url: '/open-apis/application/v6/scopes' });
        return (r?.data?.scopes || []).filter((x) => x.grant_status === 1).map((x) => x.scope_name);
      } catch (e) { log('查应用权限失败:', e?.response?.data?.msg || e.message); return null; }
    },
    async react(messageId, emoji) {
      const r = await client.im.v1.messageReaction.create({ path: { message_id: messageId }, data: { reaction_type: { emoji_type: emoji } } });
      return r?.data?.reaction_id;
    },
    async unreact(messageId, reactionId) {
      await client.im.v1.messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId } });
    },
    /**
     * 一条消息现在的状态（用户消息等待结束时核对用）：{ deleted: true } 撤回或删除了；{ updated: true, text } 改过，
     * text 按收消息时的规则整理（去掉 @ 占位、下载附件）；{ updated: false } 没变；null 查不到。
     * 和取被引用的消息是同一个接口（im:message 或 im:message:readonly；群消息另需 im:message.group_msg）。飞书没有「消息被编辑」的事件，只能这样查。
     */
    async messageState(messageId) {
      let res;
      try { res = await client.im.v1.message.get({ path: { message_id: messageId } }); } catch (e) {
        if (e?.response?.data?.code === 230110) return { deleted: true }; // 消息已被删除
        throw e;
      }
      if (res?.code === 230110) return { deleted: true };
      const item = res?.data?.items?.[0];
      if (!item) return null;
      if (item.deleted) return { deleted: true };
      if (!item.updated) return { updated: false };
      const got = extractContent({ message_type: item.msg_type, content: item.body?.content });
      if (!got) return { updated: true };
      return { updated: true, text: (clean(got.text) + await fetchFiles(messageId, got.files)).trim() };
    },
    /** 解散一个群（bot 是群主才行）。 */
    async disbandGroup(chatId) {
      await client.im.v1.chat.delete({ path: { chat_id: chatId } });
    },
    async renameGroup(chatId, name) {
      await client.im.v1.chat.update({ path: { chat_id: chatId }, data: { name } });
    },
    async pin(messageId, on) {
      if (on) await client.im.v1.pin.create({ data: { message_id: messageId } });
      else await client.im.v1.pin.delete({ path: { message_id: messageId } });
    },
    /** 群成员的显示名，查不到返回 ''。 */
    async userName(chatId, openId) {
      if (!names.has(chatId)) {
        const res = await client.im.v1.chatMembers.get({ path: { chat_id: chatId }, params: { member_id_type: 'open_id', page_size: 100 } });
        names.set(chatId, new Map((res?.data?.items || []).map((m) => [m.member_id, m.name])));
      }
      return names.get(chatId).get(openId) || '';
    },
    // quote = 普通的引用回复（留在对方那条消息所在的位置），否则回进话题
    // strict = 最终没发出去时抛出原因（缺省只记日志，返回空对象）
    async deliver(chatId, msgType, content, replyTo, quote, { strict = false, threadOnly = false } = {}) {
      const checked = (res) => {
        if (strict && !res?.data?.message_id) throw new Error(res?.msg || '飞书没有返回消息编号');
        return res;
      };
      const info = (res) => {
        const d = res?.data || {};
        if (replyTo && !loggedThreadKeys) { loggedThreadKeys = true; log('thread reply fields:', Object.keys(d).join(',')); }
        return { id: d.message_id, threadId: d.thread_id, threadPos: d.thread_message_position ?? d.message_position };
      };
      const create = () => client.im.v1.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: chatId, msg_type: msgType, content } });
      try {
        return info(checked(replyTo
          ? await client.im.v1.message.reply({ path: { message_id: replyTo }, data: { msg_type: msgType, content, reply_in_thread: !quote } })
          : await create()));
      } catch (e) {
        let err = e;
        log('feishu send failed:', e?.response?.data?.msg || e.message);
        // 话题回不进去、引用回复发不出去（锚点或被引用的消息被撤回等）时退回主聊天流直接发，消息不能丢
        if (replyTo && !threadOnly) {
          try { return { id: checked(await create())?.data?.message_id }; } catch (e2) { err = e2; log('feishu send fallback failed:', e2?.response?.data?.msg || e2.message); }
        }
        if (strict) throw new Error(`发送失败：${err?.response?.data?.msg || err.message}`);
        return {};
      }
    },
  };
}
