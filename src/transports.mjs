import readline from 'node:readline';
import { chunkText } from './parse.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { log, HOME } from './config.mjs';

/** 用户发来的图片和文件存在这里，大总管和子任务按路径读。 */
export const FILES_DIR = path.join(HOME, 'files');

/** 本地终端：不连飞书，用来验证 router 与子任务。 */
let groupSeq = 0;
let msgSeq = 0;

export function consoleTransport() {
  let lastMention;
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
        const asGuest = text.startsWith('~');
        if (asGuest) text = text.slice(1).trim();
        // 「!OK」= 给最近一条 @ 你的通知点表情
        const re = text.match(/^!(\w+)$/);
        if (re) { onMessage({ reaction: re[1], parentId: lastMention, senderId: 'local', trusted: true }); return; }
        const rp = text.match(/^\^(m\d+)?\s+([\s\S]+)$/);
        if (rp) { text = rp[2]; rp[1] ||= lastMention; }
        if (text) onMessage({ chatId: current, chatType: current === 'p2p' ? 'p2p' : 'group', mentioned: true, threadTask: th ? th[1] : undefined, parentId: rp ? rp[1] : undefined, messageId: `u${++msgSeq}`, senderId: asGuest ? 'guest1' : 'local', text, trusted: !asGuest });
      });
      rl.on('close', () => process.emit('SIGTERM'));
    },
    async send(chatId, text, opts = {}) {
      const id = `m${++msgSeq}`;
      console.log(`\n🤖 [${chatId}${opts.replyTo ? (opts.quote ? ` ↩回复 ${opts.replyTo}` : ` ↳话题 ${opts.replyTo}`) : ''}] (${id}) ${opts.mention ? '@你 ' : ''}${text}\n`);
      if (opts.mention) lastMention = id;
      return { id, threadId: opts.replyTo && !opts.quote ? `omt_${opts.replyTo}` : undefined };
    },
    async sendImage(chatId, file, opts = {}) { console.log(`\n🤖 [${chatId}${opts.replyTo ? ` ↳话题 ${opts.replyTo}` : ''}] 〔图片：${file}〕\n`); return { id: `m${++msgSeq}` }; },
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

/** 取出文字和附件。返回 { text, files: [{ type: 'image' | 'file', key, name }] }；认不出的消息类型返回 null。 */
function extractContent(message) {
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
export async function feishuTransport(cfg) {
  const lark = await import('@larksuiteoapi/node-sdk');
  const { appId, appSecret } = cfg.feishu;
  if (!appId || !appSecret) throw new Error('缺少飞书 appId / appSecret：先 `botproxy init` 再编辑配置文件');
  if (!['feishu', 'lark'].includes(cfg.feishu.domain)) throw new Error(`feishu.domain 只能是 feishu 或 lark：${cfg.feishu.domain}`);
  const domain = cfg.feishu.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
  const client = new lark.Client({ appId, appSecret, domain });
  const seen = new Set();
  const startedAt = Date.now();
  let loggedThreadKeys = false;
  const names = new Map(); // chatId -> Map(open_id -> 显示名)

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
          const mentioned = (message.mentions || []).length > 0;
          const got = extractContent(message);
          if (got === null) {
            setImmediate(() => this.send(message.chat_id, '这种消息我还看不了：目前支持文字、图片、文件和图文混排。').catch(() => {}));
            return;
          }
          let text = got.text.replace(/@_user_\d+/g, '').replace(/@_all/g, '').trim();
          if (!text && !got.files.length) return;
          setImmediate(async () => {
            // 图片和文件先下载到本机，把路径告诉大总管
            for (const [i, f] of got.files.entries()) {
              try {
                fs.mkdirSync(FILES_DIR, { recursive: true });
                const safe = f.name ? `-${path.basename(f.name).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(-80)}` : '';
                let dest = path.join(FILES_DIR, `${message.message_id}-${i}${safe}`);
                const res = await client.im.v1.messageResource.get({ path: { message_id: message.message_id, file_key: f.key }, params: { type: f.type } });
                await res.writeFile(dest);
                dest = withExt(dest);
                text += `\n[用户发来${f.type === 'image' ? '图片' : '文件'}：${dest}]`;
              } catch (e) {
                log('download attachment failed:', e?.response?.data?.msg || e.message);
                text += `\n[用户发来一${f.type === 'image' ? '张图片' : '个文件'}，但下载失败：${e?.response?.data?.msg || e.message}]`;
              }
            }
            text = text.trim();
            onMessage({
            chatId: message.chat_id,
            chatType: isGroup ? 'group' : 'p2p',
            mentioned,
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
      const ws = new lark.WSClient({ appId, appSecret, domain, loggerLevel: lark.LoggerLevel.info });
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
     * 发文字消息，返回第一条的 { id, threadId, threadPos }。
     * opts.replyTo：回在这条消息的话题下；opts.mention：开头 @ 这个 open_id。
     */
    async send(chatId, text, opts = {}) {
      let first;
      const parts = chunkText(text);
      for (let i = 0; i < parts.length; i++) {
        const body = (i === 0 && opts.mention ? `<at user_id="${opts.mention}"></at> ` : '') + parts[i];
        const r = await this.deliver(chatId, 'text', JSON.stringify({ text: body }), opts.replyTo, opts.quote);
        first ||= r;
      }
      return first || {};
    },
    /** 发富文本：rows 的每段是 { text, href? }，带 href 的是可点的链接。发不出去时退回纯文字。 */
    async sendPost(chatId, title, rows, opts = {}) {
      const content = rows.map((r) => r.map((x) => (x.href ? { tag: 'a', text: x.text, href: x.href } : { tag: 'text', text: x.text })));
      const r = await this.deliver(chatId, 'post', JSON.stringify({ zh_cn: { title, content } }), opts.replyTo);
      if (r.id) return r;
      return this.send(chatId, `${title}\n${rows.map((row) => row.map((x) => x.text).join('')).join('\n')}`, opts);
    },
    /** Pin / 取消 Pin一条消息。需要应用有 Pin 消息的权限。 */
    /** 发一张本机的图片。需要应用有上传图片的权限（im:resource）。 */
    async sendImage(chatId, file, opts = {}) {
      let key;
      try {
        const up = await client.im.v1.image.create({ data: { image_type: 'message', image: fs.createReadStream(file) } });
        key = up?.image_key || up?.data?.image_key;
        if (!key) throw new Error('飞书没有返回图片编号');
      } catch (e) {
        const msg = e?.response?.data?.msg || e.message;
        log('upload image failed:', msg);
        throw new Error(/scope|permission|Access denied/i.test(msg) ? `应用缺少上传图片的权限（im:resource），开通并发布新版本后再试。${msg}` : msg);
      }
      return this.deliver(chatId, 'image', JSON.stringify({ image_key: key }), opts.replyTo, opts.quote);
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
    async deliver(chatId, msgType, content, replyTo, quote) {
      const info = (res) => {
        const d = res?.data || {};
        if (replyTo && !loggedThreadKeys) { loggedThreadKeys = true; log('thread reply fields:', Object.keys(d).join(',')); }
        return { id: d.message_id, threadId: d.thread_id, threadPos: d.thread_message_position ?? d.message_position };
      };
      const create = () => client.im.v1.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: chatId, msg_type: msgType, content } });
      try {
        return info(replyTo
          ? await client.im.v1.message.reply({ path: { message_id: replyTo }, data: { msg_type: msgType, content, reply_in_thread: !quote } })
          : await create());
      } catch (e) {
        log('feishu send failed:', e?.response?.data?.msg || e.message);
        // 话题回不进去（锚点被撤回等）时退回主聊天流，消息不能丢
        if (replyTo) {
          try { return { id: (await create())?.data?.message_id }; } catch (e2) { log('feishu send fallback failed:', e2?.response?.data?.msg || e2.message); }
        }
        return {};
      }
    },
  };
}
