/**
 * 假 Telegram Bot API：本地 HTTP 服务，不连外网。
 *
 *   const tg = await startFakeTelegram();           // 默认 token 'fake-token'
 *   createTelegram({ env: { YUAN_SECRET_TELEGRAM_BOT_TOKEN: tg.token }, proxy: null, apiBase: tg.url })
 *
 * 塞消息（返回 update_id）：
 *   tg.pushText(chatId, text, { userId?, username?, chatType? })     // chatType 默认 'private'
 *   tg.pushPhoto(chatId, bytes, { caption? })                        // 两档尺寸，取最大
 *   tg.pushDocument(chatId, name, bytes) / tg.pushVoice(chatId, bytes) / tg.pushAudio(chatId, name, bytes)
 *   tg.repush(updateId)                                              // 同一 update 再推一次（模拟平台重推）
 *
 * 观察：
 *   tg.sent            每次 sendMessage / sendDocument / sendChatAction / setMessageReaction 的记录
 *                      { method, chat_id, text?, parse_mode?, fileName?, fileBytes?, message_id?, reaction? }
 *   tg.sentOf('sendMessage')
 *   tg.confirmedOffset 客户端最近一次 getUpdates 传来的 offset
 *   tg.calls           全部方法调用名，按顺序（含 getMe / getUpdates / getFile）
 *
 * 故障：
 *   tg.revoke()        之后所有 bot 调用返回 401（token 被吊销）
 *   tg.failNext(n)     接下来 n 次 getUpdates 直接断开连接（网络错）
 *   tg.failReaction(n) 接下来 n 次 setMessageReaction 返回 400（不记进 sent）
 *   tg.close()
 *
 * getUpdates 没有新消息时挂起，推送或 1 秒后返回，不真等 30 秒。
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export type TgSent = { method: string; chat_id: string; text?: string; parse_mode?: string; fileName?: string; fileBytes?: Buffer; message_id?: number; reaction?: { type: string; emoji: string }[] };
type Update = { update_id: number; message: Record<string, unknown> };

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

export async function startFakeTelegram(opts: { token?: string } = {}) {
  const token = opts.token ?? 'fake-token';
  let nextUpdate = 1;
  let messageId = 100;
  let revoked = false;
  let dropGetUpdates = 0;
  let failReactions = 0;
  let waiter: (() => void) | undefined;
  const all = new Map<number, Update>();
  let pending: Update[] = [];
  const files = new Map<string, { path: string; bytes: Buffer }>();
  const sent: TgSent[] = [];
  const calls: string[] = [];
  const state = { confirmedOffset: 0 };

  const wake = () => { const w = waiter; waiter = undefined; w?.(); };
  const push = (message: Record<string, unknown>) => {
    const update = { update_id: nextUpdate++, message: { message_id: messageId++, date: 0, ...message } };
    all.set(update.update_id, update);
    pending.push(update);
    wake();
    return update.update_id;
  };
  const addFile = (bytes: Buffer, path: string) => {
    const id = `file-${files.size + 1}`;
    files.set(id, { path, bytes });
    return id;
  };
  const chat = (chatId: number, chatType = 'private') => ({ id: chatId, type: chatType });
  const from = (userId: number, username?: string) => ({ id: userId, is_bot: false, first_name: 'T', ...(username ? { username } : {}) });
  type Who = { userId?: number; username?: string; chatType?: string };
  const base = (chatId: number, who: Who) => ({ chat: chat(chatId, who.chatType), from: from(who.userId ?? chatId, who.username) });

  const server: Server = createServer(async (req, res) => {
    const reply = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const url = req.url ?? '';
    const download = /^\/file\/bot([^/]+)\/(.+)$/.exec(url);
    if (download) {
      const file = [...files.values()].find((f) => f.path === decodeURIComponent(download[2] as string));
      if (!file) { res.writeHead(404); res.end(); return; }
      res.writeHead(200); res.end(file.bytes); return;
    }
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(url);
    if (!m) { reply(404, { ok: false, error_code: 404, description: 'Not Found' }); return; }
    const [, urlToken, method] = m as unknown as [string, string, string];
    calls.push(method);
    if (revoked || urlToken !== token) { reply(401, { ok: false, error_code: 401, description: 'Unauthorized' }); return; }
    const raw = await readBody(req);
    const type = req.headers['content-type'] ?? '';
    if (method === 'getMe') { reply(200, { ok: true, result: { id: 1, is_bot: true, username: 'fake_bot' } }); return; }
    if (method === 'getUpdates') {
      if (dropGetUpdates > 0) { dropGetUpdates--; req.socket.destroy(); return; }
      const body = JSON.parse(raw.toString() || '{}') as { offset?: number };
      if (body.offset !== undefined) {
        state.confirmedOffset = body.offset;
        pending = pending.filter((u) => u.update_id >= (body.offset as number));
      }
      if (!pending.length) await new Promise<void>((r) => { waiter = r; setTimeout(r, 1000).unref(); });
      reply(200, { ok: true, result: pending.slice() });
      return;
    }
    if (method === 'getFile') {
      const { file_id } = JSON.parse(raw.toString()) as { file_id: string };
      const file = files.get(file_id);
      if (!file) { reply(400, { ok: false, error_code: 400, description: 'file not found' }); return; }
      reply(200, { ok: true, result: { file_id, file_path: file.path } });
      return;
    }
    if (method === 'sendMessage' || method === 'sendChatAction') {
      const body = JSON.parse(raw.toString()) as { chat_id: string; text?: string; parse_mode?: string };
      sent.push({ method, chat_id: String(body.chat_id), text: body.text, parse_mode: body.parse_mode });
      reply(200, { ok: true, result: { message_id: messageId++ } });
      return;
    }
    if (method === 'setMessageReaction') {
      if (failReactions > 0) { failReactions--; reply(400, { ok: false, error_code: 400, description: 'REACTION_INVALID' }); return; }
      const body = JSON.parse(raw.toString()) as { chat_id: string; message_id: number; reaction: { type: string; emoji: string }[] };
      sent.push({ method, chat_id: String(body.chat_id), message_id: body.message_id, reaction: body.reaction });
      reply(200, { ok: true, result: true });
      return;
    }
    if (method === 'sendDocument') {
      const form = await new Response(new Uint8Array(raw), { headers: { 'content-type': type } }).formData();
      const doc = form.get('document') as File;
      sent.push({ method, chat_id: String(form.get('chat_id')), fileName: doc.name, fileBytes: Buffer.from(await doc.arrayBuffer()) });
      reply(200, { ok: true, result: { message_id: messageId++ } });
      return;
    }
    reply(404, { ok: false, error_code: 404, description: `no method ${method}` });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  return {
    token,
    url: `http://127.0.0.1:${port}`,
    sent,
    calls,
    get confirmedOffset() { return state.confirmedOffset; },
    sentOf: (method: string) => sent.filter((s) => s.method === method),
    pushText: (chatId: number, text: string, who: Who = {}) => push({ ...base(chatId, who), text }),
    pushPhoto: (chatId: number, bytes: Buffer, who: Who & { caption?: string } = {}) => {
      const small = addFile(Buffer.from('small'), `photos/s-${nextUpdate}.jpg`);
      const big = addFile(bytes, `photos/b-${nextUpdate}.jpg`);
      return push({ ...base(chatId, who), photo: [{ file_id: small }, { file_id: big }], ...(who.caption ? { caption: who.caption } : {}) });
    },
    pushDocument: (chatId: number, name: string, bytes: Buffer, who: Who = {}) =>
      push({ ...base(chatId, who), document: { file_id: addFile(bytes, `documents/${name}`), file_name: name } }),
    pushVoice: (chatId: number, bytes: Buffer, who: Who = {}) =>
      push({ ...base(chatId, who), voice: { file_id: addFile(bytes, `voice/v-${nextUpdate}.oga`) } }),
    pushAudio: (chatId: number, name: string, bytes: Buffer, who: Who = {}) =>
      push({ ...base(chatId, who), audio: { file_id: addFile(bytes, `music/${name}`), file_name: name } }),
    repush(updateId: number) {
      const u = all.get(updateId);
      if (u) { pending.push(u); wake(); }
    },
    revoke() { revoked = true; wake(); },
    failNext(n: number) { dropGetUpdates = n; wake(); },
    failReaction(n: number) { failReactions = n; },
    close: () => new Promise<void>((r) => { wake(); server.closeAllConnections(); server.close(() => r()); }),
  };
}

export type FakeTelegram = Awaited<ReturnType<typeof startFakeTelegram>>;
