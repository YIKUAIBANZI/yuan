import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { Agent, type AgentOptions } from 'node:https';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { default as MakeSocket, useMultiFileAuthState, WAMessage, WASocket, WAVersion } from 'baileys';
import { SCANNED_TEXT } from './approval-text.ts';
import type { ChannelAdapter, ChannelSink, Incoming } from './types.ts';

/** 适配器用到的那几样；测试注入假的。 */
export type WaSocket = Pick<WASocket, 'ev' | 'user' | 'sendMessage' | 'logout' | 'end'>;
export type WaSocketFactory = (config: { auth: Awaited<ReturnType<typeof useMultiFileAuthState>>['state']; version: WAVersion; agent?: Agent }) => WaSocket;

const BACKOFF_MS = [1000, 2000, 5000, 10000];
/** 版本号太旧，WhatsApp 一连上就这么拒；baileys 的 DisconnectReason 里没有它。 */
const VERSION_REFUSED = 405;
// 已经是最新的还被拒：等新版本发出来，不用几秒一趟地撞。
const NEWER_VERSION_MS = 30 * 60_000;
const log = (...args: unknown[]) => console.error('[whatsapp]', ...args);
// 自己发出去的也会在自聊里回流（本机报一遍，平台还会再来，隔了重启也会补），不能当成主人的话。
// 号由元自己起：样子照 baileys 的（3EB0 加 18 位十六进制），后一半是前一半算出来的，光看号就认得出，不用记、重启也不忘。
const signed = (head: string) => head + createHash('sha256').update(`yuan:${head}`).digest('hex').slice(0, 10).toUpperCase();
const ownId = () => signed(`3EB0${randomBytes(4).toString('hex').toUpperCase()}`);
const isOwnId = (id: string) => id.length === 22 && signed(id.slice(0, 12)) === id;
type ILogger = NonNullable<Parameters<typeof MakeSocket>[0]['logger']>;
const quiet: ILogger = { level: 'silent', child: () => quiet, trace() {}, debug() {}, info() {}, warn() {}, error() {} };
const mask = (jid: string) => { const d = jid.split('@')[0]?.split(':')[0] ?? ''; return d.length > 7 ? `${d.slice(0, 3)}****${d.slice(-4)}` : `${d.slice(0, 2)}****`; };

const realSocket = (makeWASocket: typeof MakeSocket, { auth, version, agent }: Parameters<WaSocketFactory>[0]): WaSocket => makeWASocket({
  auth, version, logger: quiet, markOnlineOnConnect: false, syncFullHistory: false,
  ...(agent && { agent, fetchAgent: agent }),
});

export function createWhatsapp(opts: { proxy: string | null; socket?: WaSocketFactory; download?: (m: WAMessage) => Promise<Buffer>; /** 现在的 WhatsApp 网页版版本号；取不到就抛。 */ latestVersion?: () => Promise<WAVersion> }): ChannelAdapter {
  // baileys 加载要两三百毫秒，真要连的时候才加载；下面用到它的都在 connect 之后。
  let wa: typeof import('baileys');
  const makeSocket: WaSocketFactory = opts.socket ?? ((config) => realSocket(wa.default, config));
  // Node 自带的代理隧道（proxyEnv），baileys 的 WebSocket、媒体下载和取版本号都走它；后两样是 axios，要另外交代。
  const agent = opts.proxy ? new Agent({ proxyEnv: { HTTPS_PROXY: opts.proxy } } as AgentOptions) : undefined;
  const viaProxy = agent ? { httpsAgent: agent, proxy: false as const } : {};
  const download = opts.download ?? ((m: WAMessage) => wa.downloadMediaMessage(m, 'buffer', { options: viaProxy }));
  const latestVersion = opts.latestVersion ?? (async () => {
    // 它取不到也不抛，回的是自带的旧版本号加 error。
    const got = await wa.fetchLatestBaileysVersion({ ...viaProxy, timeout: 8000 });
    if (got.error) throw new Error(got.error instanceof Error ? got.error.message : String(got.error));
    return got.version;
  });
  let version: WAVersion | undefined;
  let sink: ChannelSink | undefined;
  let sock: WaSocket | undefined;
  let stopped = false;
  // 第几次连：加载 baileys 的工夫里又点了扫码或断开，先前那次作废。
  let round = 0;
  let fails = 0;
  // 扫上到真正连上中间隔着一次重连（515），得跨连接记着。
  let paired = false;
  let inbox: Promise<void> = Promise.resolve();

  const started = () => { if (!sink) throw new Error('WhatsApp 适配器还没 start'); return sink; };
  const authDir = () => started().secretsDir;
  const me = () => sock?.user ? wa.jidNormalizedUser(sock.user.id) : '';
  const isSelf = (jid: string | null | undefined) => !!jid && !!sock?.user && [sock.user.id, sock.user.lid].some(id => id && wa.jidNormalizedUser(id) === wa.jidNormalizedUser(jid));

  async function toIncoming(m: WAMessage, s: ChannelSink): Promise<Incoming> {
    // 限时消息、带说明的文件外面都多包一层。
    const msg = wa.normalizeMessageContent(m.message) ?? {};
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
    const mine = ++round;
    wa = await import('baileys');
    version ??= wa.DEFAULT_CONNECTION_CONFIG.version;
    const { state, saveCreds } = await wa.useMultiFileAuthState(authDir());
    // stop、扫码、断开那会儿这条还没建起来，没有连接可关，只能在这里不建。
    if (stopped || mine !== round) return;
    const current = makeSocket({ auth: state, version, ...(agent && { agent }) });
    sock = current;
    let shown = false;
    current.ev.on('creds.update', saveCreds);
    current.ev.on('connection.update', (u) => {
      if (sock !== current || stopped) return;
      if (u.qr) { shown = true; s.setState({ state: 'needs_scan', qr: u.qr }); }
      // 手机扫上了，码用过了：到连上之间显示在连。
      if (u.isNewLogin) { paired = true; s.setState({ state: 'connecting' }); }
      if (u.connection === 'open') {
        fails = 0;
        // 扫码的号就是主人；新扫码时绑，平常重连不动「最近说话的渠道」。登录着却没有主人的（扫上那一下 core 停了）补绑，不然说什么都没人理。
        if (paired || !s.isOwner(me())) s.bindOwner({ id: me(), label: mask(me()), chatId: me() });
        s.setState({ state: 'connected' });
        // 主人得知道去哪跟元说话：在他自己的聊天里先开口。
        if (paired) void send({ chatId: me() }, { kind: 'text', text: SCANNED_TEXT }).catch((error: unknown) => log('连上那句没发出去', error instanceof Error ? error.message : error));
        paired = false;
      }
      if (u.connection === 'close') void closed(s, current, state.creds.me !== undefined, shown, u.lastDisconnect?.error);
    });
    // 元没连着时主人说的话，连上后标成 append 补来，和平常的一样收；重复的由 Gateway 按消息号挡。
    current.ev.on('messages.upsert', ({ messages }) => {
      // 一批接一批地收：图还在下载时，主人紧跟着说的「看这张」不能抢到前面去。
      inbox = inbox.then(async () => {
        for (const m of messages) {
          // 自己发出去的不算，回流几遍都不算；点的表情、手机和关联设备之间对钥匙的消息不是一句话。
          if (isOwnId(m.key.id ?? '') || !m.key.fromMe || !isSelf(m.key.remoteJid) || !m.message || m.message.reactionMessage || m.message.protocolMessage) continue;
          const incoming = await toIncoming(m, s);
          if (!incoming.text && !incoming.files.length) { log('这种消息还不会收', Object.keys(m.message).join()); continue; }
          await s.receive(incoming);
        }
      }).catch((error: unknown) => log('收消息出错', error instanceof Error ? error.message : error));
    });
  }

  async function closed(s: ChannelSink, current: WaSocket, loggedIn: boolean, shown: boolean, error: Error | undefined) {
    if (stopped) return;
    const code = (error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
    // 扫码配对完 WhatsApp 要求马上重连一次（515），不算掉线。
    if (code !== wa.DisconnectReason.restartRequired) log('断了', code, error?.message);
    if (code === wa.DisconnectReason.loggedOut) {
      clearAuth();
      s.setState({ state: 'needs_scan', error: '手机上退出了 WhatsApp，重新扫码。' });
      return;
    }
    let refused: string | undefined;
    let wait = BACKOFF_MS[Math.min(fails, BACKOFF_MS.length - 1)];
    if (code === VERSION_REFUSED) {
      const latest = await latestVersion().catch((e: unknown) => { log('没取到新版本号', e instanceof Error ? e.message : e); return null; });
      // 取的这几秒里可能停了、登出了或换了张码。
      if (stopped || sock !== current) return;
      // 只有拿到不一样的才马上再连，换过还被拒就落到下面，不会转圈。
      if (latest && latest.join() !== version?.join()) {
        log(`版本号 ${version?.join('.')} 被拒，换成 ${latest.join('.')} 再连`);
        version = latest;
        launch(s);
        return;
      }
      refused = latest ? 'WhatsApp 不认元用的版本号，暂时没有更新的可换。' : 'WhatsApp 不认元用的版本号，新的没取到。';
      if (latest) wait = NEWER_VERSION_MS;
    }
    if (!loggedIn) {
      s.setState(refused ? { state: 'off', error: refused } : shown ? { state: 'needs_scan', error: '二维码过期了，换一张。' }
        : { state: 'off', error: opts.proxy ? '连不上 WhatsApp，看看代理开着没。' : '连不上 WhatsApp。这里的网络要走代理的话，写进 yuan.yaml 的 proxy，再重启元。' });
      return;
    }
    if (code !== wa.DisconnectReason.restartRequired) {
      s.setState({ state: 'disconnected', error: refused ?? '连不上 WhatsApp，正在重试。' });
      fails++;
      await sleep(wait, undefined, { ref: false });
    }
    // 等的这几秒里可能停了、登出了或换了张码，旧连接不能再接回来。
    if (!stopped && sock === current) launch(s);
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

  const send: ChannelAdapter['send'] = async (to, part) => {
    const live = sock;
    if (!live) throw new Error('WhatsApp 没连上');
    await live.sendMessage(to.chatId, part.kind === 'text' ? { text: part.text }
      : { document: readFileSync(part.path), fileName: part.name, mimetype: 'application/octet-stream' }, { messageId: ownId() });
  };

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
    send,
    async react(to, platformMsgId, emoji) {
      const live = sock;
      if (!live) throw new Error('WhatsApp 没连上');
      // 主人的自聊：来话都是 fromMe。
      await live.sendMessage(to.chatId, { react: { text: emoji, key: { remoteJid: to.chatId, fromMe: true, id: platformMsgId } } }, { messageId: ownId() });
    },
    async login() {
      sock?.end(undefined);
      sock = undefined;
      paired = false;
      clearAuth();
      // 二维码要等几秒才来，先让看板知道在连。
      started().setState({ state: 'connecting' });
      launch(started());
    },
    async logout() {
      round++;
      const old = sock;
      sock = undefined;
      // 断网时通知不到 WhatsApp，会抛；本机登录态照样要清，手机上那条「已关联的设备」留着。
      try { await old?.logout(); } catch (error) {
        log('登出没通知到 WhatsApp', error instanceof Error ? error.message : error);
        old?.end(undefined);
      }
      clearAuth();
      started().setState({ state: 'off' });
    },
  };
}
