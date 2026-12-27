/**
 * 假 WhatsApp 套接字：替掉 baileys 的 makeWASocket，不连外网。auth 目录用真的 useMultiFileAuthState。
 *
 *   const wa = fakeWhatsapp();
 *   createWhatsapp({ proxy: null, socket: wa.factory, download: wa.download })
 *
 * 扫码：适配器 login() 起新套接字后，wa.scan() 推二维码、配对、连上（creds.me 写盘）。
 * 已登录重启：适配器 start() 时套接字一建好就 wa.open()。
 * 塞消息：wa.pushText(text) / wa.pushDocument(name, bytes) / wa.pushReaction(emoji, toId)，都是主人在「给自己发消息」里说的。
 * 观察：wa.sent（发出去的 text / 文件名 / react），wa.sockets（建过几次）。
 * 故障：wa.close(code) 断开（401 是手机上登出，515 是要求重启）；wa.failSend(n) 接下来 n 次发送抛错。
 */
import { EventEmitter } from 'node:events';
import type { WAMessage } from 'baileys';
import type { WaSocket, WaSocketFactory } from '../../src/channels/whatsapp.ts';

export const WA_ME = '8613812345678';
const JID = `${WA_ME}@s.whatsapp.net`;

export function fakeWhatsapp() {
  const files = new Map<string, Buffer>();
  const sent: { to: string; text?: string; fileName?: string; bytes?: Buffer; react?: { text: string; key: { remoteJid: string; fromMe: boolean; id: string } } }[] = [];
  const sockets: { ev: EventEmitter; auth: Parameters<WaSocketFactory>[0]['auth']; user?: { id: string; lid?: string } }[] = [];
  let seq = 0;
  let failSend = 0;
  const current = () => { const s = sockets.at(-1); if (!s) throw new Error('适配器还没建套接字'); return s; };
  const emit = (name: string, data: unknown) => current().ev.emit(name, data);
  const upsert = (message: WAMessage['message'], id = `in-${++seq}`) =>
    emit('messages.upsert', { type: 'notify', messages: [{ key: { id, fromMe: true, remoteJid: JID }, message }] });

  const factory: WaSocketFactory = ({ auth }) => {
    const ev = new EventEmitter();
    const s: (typeof sockets)[number] = { ev, auth, ...(auth.creds.me && { user: { id: `${WA_ME}:7@s.whatsapp.net` } }) };
    sockets.push(s);
    const sock = {
      ev: { on: (name: string, fn: (...a: unknown[]) => void) => ev.on(name, fn) },
      get user() { return s.user; },
      async sendMessage(to: string, content: { text?: string; document?: Buffer; fileName?: string; react?: { text: string; key: { remoteJid: string; fromMe: boolean; id: string } } }) {
        if (failSend > 0) { failSend--; throw new Error('fake whatsapp send failed'); }
        sent.push({ to, ...(content.react && { react: content.react }), ...(content.text !== undefined && { text: content.text }), ...(content.fileName && { fileName: content.fileName, bytes: content.document }) });
        const id = `out-${++seq}`;
        // 自聊里自己发的也会从服务器回流一遍，晚于 sendMessage 返回。
        setTimeout(() => upsert(content.react ? { reactionMessage: { text: content.react.text, key: content.react.key } } : content.text !== undefined ? { conversation: content.text } : { documentMessage: { fileName: content.fileName } }, id), 5);
        return { key: { id } };
      },
      async logout() { ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } }); },
      end() { /* 适配器自己丢掉引用 */ },
    };
    return sock as unknown as WaSocket;
  };

  return {
    factory, sent, sockets,
    download: async (m: WAMessage) => files.get(m.key.id ?? '') ?? Buffer.alloc(0),
    scan() {
      const s = current();
      emit('connection.update', { qr: 'fake-wa-qr' });
      s.auth.creds.me = { id: `${WA_ME}:7@s.whatsapp.net`, name: 'Banz' };
      s.user = { id: `${WA_ME}:7@s.whatsapp.net` };
      emit('creds.update', { me: s.auth.creds.me });
      emit('connection.update', { isNewLogin: true });
      emit('connection.update', { connection: 'open' });
    },
    open() { emit('connection.update', { connection: 'open' }); },
    close(code: number) { emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: code } } } }); },
    pushText: (text: string) => upsert({ conversation: text }),
    pushReaction: (text: string, toId: string) => upsert({ reactionMessage: { text, key: { id: toId, fromMe: true, remoteJid: JID } } }),
    pushDocument(name: string, bytes: Buffer) {
      const id = `in-${++seq}`;
      files.set(id, bytes);
      upsert({ documentMessage: { fileName: name } }, id);
      return id;
    },
    failSend(n: number) { failSend = n; },
  };
}
export type FakeWhatsapp = ReturnType<typeof fakeWhatsapp>;
