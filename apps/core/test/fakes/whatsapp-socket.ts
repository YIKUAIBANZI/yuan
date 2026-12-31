/**
 * 假 WhatsApp 套接字：替掉 baileys 的 makeWASocket，不连外网。auth 目录用真的 useMultiFileAuthState。
 *
 *   const wa = fakeWhatsapp();
 *   createWhatsapp({ proxy: null, socket: wa.factory, download: wa.download })
 *
 * 扫码：适配器 login() 起新套接字后，wa.scan()。顺序照真的 baileys：推二维码、配对（creds.me 写盘，isNewLogin），
 * 接着这条连接以 515 断开；适配器新开一条，新的那条才 open。wa.qr() 只出码。
 * 已登录重启：适配器 start() 时套接字一建好就 wa.open()。
 * 塞消息：wa.pushText(text) / wa.pushDocument(name, bytes) / wa.pushReaction(emoji, toId)，都是主人在「给自己发消息」里说的。
 * wa.push(message, type) 塞任意消息体；元没连着时主人说的，真的是以 type 'append' 补来。
 * 自己发出去的照真的回流两遍：先 append（本机报的），再 notify。
 * 观察：wa.sent（发出去的 text / 文件名 / react），wa.sockets（建过几次，各带用的版本号）。
 * 故障：wa.close(code) 断开（401 是手机上登出，515 是要求重启）；wa.failSend(n) 接下来 n 次发送抛错；
 * wa.offline() 之后登出通知不出去、抛错。
 */
import { EventEmitter } from 'node:events';
import type { WAMessage } from 'baileys';
import type { WaSocket, WaSocketFactory } from '../../src/channels/whatsapp.ts';

export const WA_ME = '8613812345678';
const JID = `${WA_ME}@s.whatsapp.net`;

export function fakeWhatsapp() {
  const files = new Map<string, Buffer>();
  const sent: { to: string; text?: string; fileName?: string; bytes?: Buffer; react?: { text: string; key: { remoteJid: string; fromMe: boolean; id: string } } }[] = [];
  const sockets: { ev: EventEmitter; auth: Parameters<WaSocketFactory>[0]['auth']; version: string; user?: { id: string; lid?: string } }[] = [];
  let seq = 0;
  let failSend = 0;
  let offline = false;
  let pairing = false;
  const current = () => { const s = sockets.at(-1); if (!s) throw new Error('适配器还没建套接字'); return s; };
  const emit = (name: string, data: unknown) => current().ev.emit(name, data);
  const upsert = (message: WAMessage['message'], id = `in-${++seq}`, type: 'notify' | 'append' = 'notify') =>
    emit('messages.upsert', { type, messages: [{ key: { id, fromMe: true, remoteJid: JID }, message }] });
  const close = (code: number) => emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: code } } } });
  const open = () => emit('connection.update', { connection: 'open' });

  const factory: WaSocketFactory = ({ auth, version }) => {
    const ev = new EventEmitter();
    const s: (typeof sockets)[number] = { ev, auth, version: version.join('.'), ...(auth.creds.me && { user: { id: `${WA_ME}:7@s.whatsapp.net` } }) };
    sockets.push(s);
    // 配对后的那条新连接：监听挂好了才会 open。
    if (pairing) { pairing = false; setTimeout(open, 5); }
    const sock = {
      ev: { on: (name: string, fn: (...a: unknown[]) => void) => ev.on(name, fn) },
      get user() { return s.user; },
      async sendMessage(to: string, content: { text?: string; document?: Buffer; fileName?: string; react?: { text: string; key: { remoteJid: string; fromMe: boolean; id: string } } }, options?: { messageId?: string }) {
        if (failSend > 0) { failSend--; throw new Error('fake whatsapp send failed'); }
        sent.push({ to, ...(content.react && { react: content.react }), ...(content.text !== undefined && { text: content.text }), ...(content.fileName && { fileName: content.fileName, bytes: content.document }) });
        // 真的 baileys：给了 messageId 就用它当消息号（lib/Utils/messages.js 的 generateWAMessageFromContent）。
        const id = options?.messageId ?? `out-${++seq}`;
        // 回流都晚于 sendMessage 返回。
        const echo = content.react ? { reactionMessage: { text: content.react.text, key: content.react.key } } : content.text !== undefined ? { conversation: content.text } : { documentMessage: { fileName: content.fileName } };
        setTimeout(() => upsert(echo, id, 'append'), 1);
        setTimeout(() => upsert(echo, id), 5);
        return { key: { id } };
      },
      async logout() { if (offline) throw new Error('Connection Closed'); ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } }); },
      end() { /* 适配器自己丢掉引用 */ },
    };
    return sock as unknown as WaSocket;
  };

  return {
    factory, sent, sockets,
    download: async (m: WAMessage) => files.get(m.key.id ?? '') ?? Buffer.alloc(0),
    qr() { emit('connection.update', { qr: 'fake-wa-qr' }); },
    scan() {
      const s = current();
      emit('connection.update', { qr: 'fake-wa-qr' });
      s.auth.creds.me = { id: `${WA_ME}:7@s.whatsapp.net`, name: 'Banz' };
      s.user = { id: `${WA_ME}:7@s.whatsapp.net` };
      emit('creds.update', { me: s.auth.creds.me });
      pairing = true;
      emit('connection.update', { isNewLogin: true, qr: undefined });
      close(515);
    },
    open, close,
    push: (message: WAMessage['message'], type: 'notify' | 'append' = 'notify') => upsert(message, undefined, type),
    pushText: (text: string) => upsert({ conversation: text }),
    pushReaction: (text: string, toId: string) => upsert({ reactionMessage: { text, key: { id: toId, fromMe: true, remoteJid: JID } } }),
    pushDocument(name: string, bytes: Buffer) {
      const id = `in-${++seq}`;
      files.set(id, bytes);
      upsert({ documentMessage: { fileName: name } }, id);
      return id;
    },
    failSend(n: number) { failSend = n; },
    offline() { offline = true; },
  };
}
