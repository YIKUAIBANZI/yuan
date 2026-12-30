/**
 * 假微信 iLink：本地 HTTP 服务（API 和 CDN 同一个端口），不连外网。
 *
 *   const wx = await startFakeWeixin();
 *   createWeixin({ apiBase: wx.url, cdnBase: wx.cdn })
 *
 * 扫码：适配器 login() 拿码后，wx.confirm(userId) 让下一次 get_qrcode_status 返回 confirmed。
 * 塞消息（返回 message_id）：
 *   wx.pushText(from, text)               // 每条带一个新的 context_token
 *   wx.pushImage(from, bytes) / wx.pushFile(from, name, bytes)   // AES-128-ECB 加密放 CDN
 *   wx.repush(messageId)                  // 同一条再进一次队列（模拟平台重推）
 * 观察：
 *   wx.sent      sendmessage 的 { to, text, context_token }
 *   wx.typing    sendtyping 的 status 序列
 *   wx.bufs      每次 getupdates 带来的 get_updates_buf
 *   wx.lastToken 最近推出去的 context_token
 *   wx.scanAsks  问过几次扫码状态
 *   wx.qrAsks    要过几次二维码
 * 故障：
 *   wx.holdQr()  之后要二维码先挂着，调返回的函数才给
 *   wx.hold()    之后 getupdates 没消息就一直挂着（真的要挂 35 秒），推送才回
 *   wx.breakScan(n) 接下来 n 次 get_qrcode_status 直接掐断连接
 *   wx.scanAnswer(status) 下一次 get_qrcode_status 回这个状态（如 need_verifycode）
 *   wx.stale()   之后 getupdates / sendmessage 一律 errcode -14
 *   wx.failSend(n) 接下来 n 次 sendmessage 返回 HTTP 500
 *
 * getupdates 没新消息时挂起，推送或 300ms 后返回空，不真等 35 秒。
 * 游标就是已发出的条数：客户端不推进游标，下次会再收到同样的消息。
 */
import { createCipheriv, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

type Msg = Record<string, unknown> & { message_id: number };

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString();
}

export async function startFakeWeixin() {
  const queue: Msg[] = [];
  const byId = new Map<number, Msg>();
  const media = new Map<string, Buffer>();
  const sent: { to: string; text: string; context_token?: string }[] = [];
  const typing: number[] = [];
  const bufs: string[] = [];
  const state = { stale: false, failSend: 0, confirmUser: '', lastToken: '', nextId: 1000, qr: 0, hold: false, breakScan: 0, scanAnswer: '', scanAsks: 0, qrGate: Promise.resolve() };
  let waiter: (() => void) | undefined;
  const wake = () => { const w = waiter; waiter = undefined; w?.(); };

  const push = (from: string, items: unknown[]) => {
    const id = state.nextId++;
    state.lastToken = `ctx-${id}`;
    const m: Msg = { message_id: id, seq: id, from_user_id: from, to_user_id: 'bot@im.bot', message_type: 1, item_list: items, context_token: state.lastToken };
    byId.set(id, m);
    queue.push(m);
    wake();
    return id;
  };
  const encrypt = (bytes: Buffer) => {
    const key = randomBytes(16);
    const param = `m${media.size + 1}`;
    const c = createCipheriv('aes-128-ecb', key, null);
    media.set(param, Buffer.concat([c.update(bytes), c.final()]));
    return { param, key };
  };

  const server = createServer(async (req, res) => {
    const reply = (body: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/c2c/download') {
      const bytes = media.get(url.searchParams.get('encrypted_query_param') ?? '');
      res.writeHead(bytes ? 200 : 404); res.end(bytes); return;
    }
    if (url.pathname === '/ilink/bot/get_bot_qrcode') { state.qr++; const n = state.qr; await state.qrGate; reply({ qrcode: `qr-${n}`, qrcode_img_content: `https://fake.weixin/qr-${n}` }); return; }
    if (url.pathname === '/ilink/bot/get_qrcode_status') {
      state.scanAsks++;
      if (state.breakScan > 0) { state.breakScan--; req.socket.destroy(); return; }
      if (state.scanAnswer) { const status = state.scanAnswer; state.scanAnswer = ''; reply({ status }); return; }
      if (state.confirmUser) {
        const user = state.confirmUser; state.confirmUser = '';
        reply({ status: 'confirmed', bot_token: 'fake-bot-token', ilink_bot_id: 'bot@im.bot', ilink_user_id: user, baseurl: `http://127.0.0.1:${port}` });
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
      reply({ status: 'wait' });
      return;
    }
    const body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
    if (url.pathname === '/ilink/bot/getupdates') {
      if (state.stale) { reply({ ret: -14, errcode: -14, errmsg: 'session timeout' }); return; }
      const buf = String(body.get_updates_buf ?? '');
      bufs.push(buf);
      const from = Number(buf || 0);
      if (queue.length <= from) await new Promise<void>((r) => { waiter = r; if (!state.hold) setTimeout(r, 300).unref(); });
      reply({ ret: 0, msgs: queue.slice(from), get_updates_buf: String(queue.length) });
      return;
    }
    if (url.pathname === '/ilink/bot/sendmessage') {
      if (state.stale) { reply({ ret: -14, errcode: -14 }); return; }
      if (state.failSend > 0) { state.failSend--; reply({}, 500); return; }
      const msg = body.msg as { to_user_id: string; context_token?: string; item_list: { text_item: { text: string } }[] };
      sent.push({ to: msg.to_user_id, text: msg.item_list[0]?.text_item.text ?? '', ...(msg.context_token && { context_token: msg.context_token }) });
      reply({ ret: 0 });
      return;
    }
    if (url.pathname === '/ilink/bot/getconfig') { reply({ ret: 0, typing_ticket: 'tt-1' }); return; }
    if (url.pathname === '/ilink/bot/sendtyping') { typing.push(Number(body.status)); reply({ ret: 0 }); return; }
    reply({ ret: -1, errmsg: 'no such path' }, 404);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    cdn: `http://127.0.0.1:${port}/c2c`,
    sent, typing, bufs,
    get lastToken() { return state.lastToken; },
    get scanAsks() { return state.scanAsks; },
    get qrAsks() { return state.qr; },
    holdQr() { let open = () => {}; state.qrGate = new Promise<void>((r) => { open = r; }); return open; },
    hold() { state.hold = true; },
    breakScan(n: number) { state.breakScan = n; },
    scanAnswer(status: string) { state.scanAnswer = status; },
    confirm(userId: string) { state.confirmUser = userId; },
    pushText: (from: string, text: string) => push(from, [{ type: 1, text_item: { text } }]),
    pushImage(from: string, bytes: Buffer) {
      const { param, key } = encrypt(bytes);
      return push(from, [{ type: 2, image_item: { media: { encrypt_query_param: param, aes_key: key.toString('base64') } } }]);
    },
    pushFile(from: string, name: string, bytes: Buffer) {
      const { param, key } = encrypt(bytes);
      // 文件的钥匙是十六进制串再 base64 一遍，和图片不一样。
      return push(from, [{ type: 4, file_item: { file_name: name, media: { encrypt_query_param: param, aes_key: Buffer.from(key.toString('hex')).toString('base64') } } }]);
    },
    repush(id: number) { const m = byId.get(id); if (m) { queue.push(m); wake(); } },
    stale() { state.stale = true; wake(); },
    failSend(n: number) { state.failSend = n; },
    close: () => new Promise<void>((r) => { wake(); server.closeAllConnections(); server.close(() => r()); }),
  };
}
export type FakeWeixin = Awaited<ReturnType<typeof startFakeWeixin>>;
