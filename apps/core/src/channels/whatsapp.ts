import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { Agent, type AgentOptions } from 'node:https';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import makeWASocket, { DisconnectReason, downloadMediaMessage, jidNormalizedUser, useMultiFileAuthState, type WAMessage, type WASocket } from 'baileys';
import type { ChannelAdapter, ChannelSink, Incoming } from './types.ts';

/** 适配器用到的那几样；测试注入假的。 */
export type WaSocket = Pick<WASocket, 'ev' | 'user' | 'sendMessage' | 'logout' | 'end'>;
export type WaSocketFactory = (config: { auth: Awaited<ReturnType<typeof useMultiFileAuthState>>['state']; agent?: Agent }) => WaSocket;

const BACKOFF_MS = [1000, 2000, 5000, 10000];
const log = (...args: unknown[]) => console.error('[whatsapp]', ...args);
type ILogger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>;
const quiet: ILogger = { level: 'silent', child: () => quiet, trace() {}, debug() {}, info() {}, warn() {}, error() {} };
const mask = (jid: string) => { const d = jid.split('@')[0]?.split(':')[0] ?? ''; return d.length > 7 ? `${d.slice(0, 3)}****${d.slice(-4)}` : `${d.slice(0, 2)}****`; };

const realSocket: WaSocketFactory = ({ auth, agent }) => makeWASocket({
  auth, logger: quiet, markOnlineOnConnect: false, syncFullHistory: false,
  ...(agent && { agent, fetchAgent: agent }),
});

export function createWhatsapp(opts: { proxy: string | null; socket?: WaSocketFactory; download?: (m: WAMessage) => Promise<Buffer> }): ChannelAdapter {
  const makeSocket = opts.socket ?? realSocket;
  const download = opts.download ?? ((m: WAMessage) => downloadMediaMessage(m, 'buffer', {}));
  // Node 自带的代理隧道（proxyEnv），baileys 的 WebSocket 和媒体下载都走它。
  const agent = opts.proxy ? new Agent({ proxyEnv: { HTTPS_PROXY: opts.proxy } } as AgentOptions) : undefined;
  // 自己发出去的也会在自聊里回流一遍，记下来不当成主人的话。
  const sentIds = new Set<string>();
  let sink: ChannelSink | undefined;
  let sock: WaSocket | undefined;
  let stopped = false;
  let fails = 0;

  const started = () => { if (!sink) throw new Error('WhatsApp 适配器还没 start'); return sink; };
  const authDir = () => started().secretsDir;
  const me = () => sock?.user ? jidNormalizedUser(sock.user.id) : '';
  const isSelf = (jid: string | null | undefined) => !!jid && !!sock?.user && [sock.user.id, sock.user.lid].some(id => id && jidNormalizedUser(id) === jidNormalizedUser(jid));

  async function toIncoming(m: WAMessage, s: ChannelSink): Promise<Incoming> {
    const msg = m.message ?? {};
    const id = m.key.id ?? '';
    const lines = [msg.conversation ?? msg.extendedTextMessage?.text ?? msg.imageMessage?.caption ?? msg.videoMessage?.caption ?? msg.documentMessage?.caption ?? ''];
    const name = msg.documentMessage ? msg.documentMessage.fileName ?? `file-${id}`
      : msg.imageMessage ? `photo-${id}.jpg` : msg.videoMessage ? `video-${id}.mp4` : msg.audioMessage ? `voice-${id}.ogg` : null;
    const files: string[] = [];
    if (name) {
      // 一个附件下不下来不该卡住整条消息；原文照收，文本里说一声。
      try { files.push(s.saveInbox(name, await download(m))); } catch (error) {
        log('附件没下下来', error instanceof Error ? error.message : error);
        lines.push(`[附件 ${name} 没收下来]`);
      }
    }
    return { channel: 'whatsapp', platformMsgId: id, sender: me(), senderLabel: mask(me()), chatId: me(), text: lines.filter(Boolean).join('\n'), files };
  }

  async function connect(s: ChannelSink) {
    const { state, saveCreds } = await useMultiFileAuthState(authDir());
    const current = makeSocket({ auth: state, ...(agent && { agent }) });
    sock = current;
    let scanned = false;
    let shown = false;
    current.ev.on('creds.update', saveCreds);
    current.ev.on('connection.update', (u) => {
      if (sock !== current || stopped) return;
      if (u.qr) { shown = true; s.setState({ state: 'needs_scan', qr: u.qr }); }
      if (u.isNewLogin) scanned = true;
      if (u.connection === 'open') {
        fails = 0;
        // 扫码的号就是主人；只在新扫码时绑，平常重连不动「最近说话的渠道」。
        if (scanned) s.bindOwner({ id: me(), label: mask(me()), chatId: me() });
        s.setState({ state: 'connected' });
      }
      if (u.connection === 'close') void closed(s, state.creds.me !== undefined, shown, (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode);
    });
    current.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return;
      void (async () => {
        for (const m of messages) {
          // 自己发出去的先认领掉（表情也要，否则号一直留在 sentIds 里）；点的表情回流进来不是一句话。
          if (sentIds.delete(m.key.id ?? '') || !m.key.fromMe || !isSelf(m.key.remoteJid) || !m.message || m.message.reactionMessage) continue;
          await s.receive(await toIncoming(m, s));
        }
      })().catch((error: unknown) => log('收消息出错', error instanceof Error ? error.message : error));
    });
  }

  async function closed(s: ChannelSink, loggedIn: boolean, shown: boolean, code: number | undefined) {
    if (stopped) return;
    if (code === DisconnectReason.loggedOut) {
      clearAuth();
      s.setState({ state: 'needs_scan', error: '手机上退出了 WhatsApp，重新扫码。' });
      return;
    }
    if (!loggedIn) {
      if (!shown) log('没等到二维码就断了', code);
      s.setState(shown ? { state: 'needs_scan', error: '二维码过期了，换一张。' }
        : { state: 'off', error: opts.proxy ? '连不上 WhatsApp，看看代理开着没。' : '连不上 WhatsApp。这里的网络要走代理的话，写进 yuan.yaml 的 proxy，再重启元。' });
      return;
    }
    // 扫码配对完 WhatsApp 要求马上重连一次（515），不算掉线。
    if (code !== DisconnectReason.restartRequired) {
      s.setState({ state: 'disconnected', error: '连不上 WhatsApp，正在重试。' });
      await sleep(BACKOFF_MS[Math.min(fails++, BACKOFF_MS.length - 1)]);
    }
    if (!stopped) await connect(s);
  }

  // 换号或登出要整套会话一起清：只删 creds.json 会留下旧号的密钥文件。
  function clearAuth() {
    for (const f of readdirSync(authDir())) rmSync(join(authDir(), f), { recursive: true, force: true });
  }

  function launch(s: ChannelSink) {
    void connect(s).catch((error: unknown) => {
      log('起不来', error instanceof Error ? error.message : error);
      s.setState({ state: 'disconnected', error: 'WhatsApp 起不来，看日志。' });
    });
  }

  return {
    id: 'whatsapp',
    binding: 'scan',
    async start(s) {
      sink = s;
      if (!existsSync(join(authDir(), 'creds.json'))) { s.setState({ state: 'off' }); return; }
      s.setState({ state: 'connecting' });
      await connect(s);
    },
    async stop() {
      stopped = true;
      sock?.end(undefined);
    },
    async send(to, part) {
      const live = sock;
      if (!live) throw new Error('WhatsApp 没连上');
      const sent = part.kind === 'text'
        ? await live.sendMessage(to.chatId, { text: part.text })
        : await live.sendMessage(to.chatId, { document: readFileSync(part.path), fileName: part.name, mimetype: 'application/octet-stream' });
      if (sent?.key.id) sentIds.add(sent.key.id);
    },
    async react(to, platformMsgId, emoji) {
      const live = sock;
      if (!live) throw new Error('WhatsApp 没连上');
      // 主人的自聊：来话都是 fromMe。
      const sent = await live.sendMessage(to.chatId, { react: { text: emoji, key: { remoteJid: to.chatId, fromMe: true, id: platformMsgId } } });
      if (sent?.key.id) sentIds.add(sent.key.id);
    },
    async login() {
      sock?.end(undefined);
      sock = undefined;
      clearAuth();
      // 二维码要等几秒才来，先让看板知道在连。
      started().setState({ state: 'connecting' });
      launch(started());
    },
    async logout() {
      const old = sock;
      sock = undefined;
      await old?.logout();
      clearAuth();
      started().setState({ state: 'off' });
    },
  };
}
