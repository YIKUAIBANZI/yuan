import { createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ChannelAdapter, ChannelSink, Incoming } from './types.ts';

// 协议照腾讯 @tencent-weixin/openclaw-weixin 2.4.10（MIT）的 src/api、src/auth/login-qr、src/cdn 自己写，见 THIRD_PARTY_NOTICES.md。
const API_BASE = 'https://ilinkai.weixin.qq.com';
const CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c';
const CLIENT_VERSION = (2 << 16) | (4 << 8) | 10;
const POLL_MS = 35_000;
const STALE_TOKEN = -14;
const BACKOFF_MS = [1000, 2000, 5000, 10000];
// 比 fetch 建连接的 10 秒上限长：挂到这时还没报错，就是微信收下了、在等消息。
const HELD_MS = 12_000;
// 等扫码时连着断这么多次才算没成；偶尔断一下，码还能扫。
const SCAN_FAILS = 5;
const SCAN_STATUS = ['wait', 'scaned', 'expired', 'scaned_but_redirect', 'confirmed'];
const ITEM = { text: 1, image: 2, voice: 3, file: 4, video: 5 } as const;

type Creds = { token: string; botId: string; userId: string; baseUrl: string };
type CdnMedia = { encrypt_query_param?: string; aes_key?: string; full_url?: string };
type Item = {
  type?: number;
  text_item?: { text?: string };
  image_item?: { media?: CdnMedia; aeskey?: string };
  voice_item?: { text?: string };
  file_item?: { media?: CdnMedia; file_name?: string };
  video_item?: { media?: CdnMedia };
};
type WxMessage = { message_id?: number; seq?: number; from_user_id?: string; group_id?: string; message_type?: number; item_list?: Item[]; context_token?: string };
type Reply = { ret?: number; errcode?: number; errmsg?: string };

const log = (...args: unknown[]) => console.error('[weixin]', ...args);
const mask = (s: string) => (s.length > 8 ? `${s.slice(0, 5)}…${s.slice(-2)}` : `${s.slice(0, 2)}…`);

class WxError extends Error {
  readonly code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}

/** 图片的钥匙是 16 字节原文的 base64；文件、视频的是 32 位十六进制串再 base64 一遍。 */
function aesKey(media: CdnMedia, hexKey?: string): Buffer {
  if (hexKey) return Buffer.from(hexKey, 'hex');
  const raw = Buffer.from(media.aes_key ?? '', 'base64');
  return raw.length === 16 ? raw : Buffer.from(raw.toString('ascii'), 'hex');
}

export function createWeixin(opts: { apiBase?: string; cdnBase?: string } = {}): ChannelAdapter {
  const cdnBase = opts.cdnBase ?? CDN_BASE;
  const abort = new AbortController();
  const tickets = new Map<string, string>();
  let sink: ChannelSink | undefined;
  let creds: Creds | undefined;
  let session: AbortController | undefined;
  let loop: Promise<void> = Promise.resolve();
  let scan: AbortController | undefined;

  const started = () => { if (!sink) throw new Error('微信适配器还没 start'); return sink; };
  const credsPath = () => join(started().secretsDir, 'creds.json');
  const base = () => creds?.baseUrl ?? opts.apiBase ?? API_BASE;
  const url = (path: string, at = base()) => new URL(path, at.endsWith('/') ? at : `${at}/`);
  const headers = () => ({ 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(CLIENT_VERSION) });
  const timeout = (ms: number, signal = abort.signal) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);

  async function post<T extends Reply>(path: string, body: object, signal: AbortSignal): Promise<T> {
    const res = await fetch(url(path), {
      method: 'POST', signal, body: JSON.stringify({ ...body, base_info: { channel_version: '2.4.10', bot_agent: 'yuan' } }),
      headers: {
        ...headers(), 'Content-Type': 'application/json', AuthorizationType: 'ilink_bot_token',
        'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString('base64'),
        ...(creds && { Authorization: `Bearer ${creds.token}` }),
      },
    });
    if (!res.ok) throw new Error(`微信 ${path} ${res.status}`);
    const json = await res.json() as T;
    const code = json.errcode || json.ret || 0;
    if (code) throw new WxError(code, `微信 ${path} ${code} ${json.errmsg ?? ''}`);
    return json;
  }

  async function download(media: CdnMedia, key: Buffer): Promise<Buffer> {
    const at = media.full_url ?? `${cdnBase}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param ?? '')}`;
    const res = await fetch(at, { signal: timeout(60_000) });
    if (!res.ok) throw new Error(`下载失败 ${res.status}`);
    const decipher = createDecipheriv('aes-128-ecb', key, null);
    return Buffer.concat([decipher.update(Buffer.from(await res.arrayBuffer())), decipher.final()]);
  }

  async function toIncoming(m: WxMessage, s: ChannelSink): Promise<Incoming> {
    // 没给编号的，拿整条的指纹当号：不同的话各是各的，重推的还是同一条。
    const id = String(m.message_id ?? m.seq ?? createHash('sha256').update(JSON.stringify(m)).digest('hex').slice(0, 32));
    const from = m.from_user_id ?? '';
    // 认主人在 Gateway，附件却在这里就落盘；不是主人的文件不下。
    const owner = s.isOwner(from);
    const lines: string[] = [];
    const files: string[] = [];
    for (const [i, item] of (m.item_list ?? []).entries()) {
      if (item.type === ITEM.text) lines.push(item.text_item?.text ?? '');
      if (item.type === ITEM.voice) lines.push(item.voice_item?.text || '[语音]');
      const media = item.type === ITEM.image ? item.image_item?.media : item.type === ITEM.file ? item.file_item?.media : item.type === ITEM.video ? item.video_item?.media : undefined;
      if (!media || !owner) continue;
      const name = item.file_item?.file_name ?? `${item.type === ITEM.image ? 'photo' : 'video'}-${id}-${i}.${item.type === ITEM.image ? 'jpg' : 'mp4'}`;
      // 一个附件下不下来不该卡住整条消息；原文照收，文本里说一声。
      try { files.push(s.saveInbox(name, await download(media, aesKey(media, item.image_item?.aeskey)))); } catch (error) {
        log('附件没下下来', error instanceof Error ? error.message : error);
        lines.push(`[附件 ${name} 没收下来]`);
      }
    }
    return {
      channel: 'weixin', platformMsgId: id, sender: from, senderLabel: mask(from), chatId: from,
      text: lines.filter(Boolean).join('\n'), files, ...(m.context_token && { contextToken: m.context_token }),
    };
  }

  async function run(s: ChannelSink, signal: AbortSignal, fresh: boolean) {
    let connected = false;
    let fails = 0;
    const up = () => { if (!connected) { connected = true; fails = 0; s.setState({ state: 'connected' }); } };
    // 刚扫上的，令牌是微信当场给的。
    if (fresh) up();
    while (!signal.aborted) {
      // 没消息时这一问要挂 35 秒才回，不能等它回来才算连上。
      const held = setTimeout(up, HELD_MS);
      try {
        const resp = await post<Reply & { msgs?: WxMessage[]; get_updates_buf?: string }>('ilink/bot/getupdates', { get_updates_buf: s.cursor() ?? '' }, timeout(POLL_MS + 5000, signal));
        up();
        for (const m of resp.msgs ?? []) {
          if (m.message_type === 1 && !m.group_id) await s.receive(await toIncoming(m, s));
        }
        if (resp.get_updates_buf) s.setCursor(resp.get_updates_buf);
      } catch (error) {
        if (signal.aborted) return;
        // 长轮询到点没消息，正常。
        if (error instanceof Error && error.name === 'TimeoutError') continue;
        if (error instanceof WxError && error.code === STALE_TOKEN) {
          s.setState({ state: 'needs_scan', error: '微信登录过期了，重新扫码。' });
          return;
        }
        clearTimeout(held);
        log(error instanceof Error ? error.message : error);
        connected = false;
        s.setState({ state: 'disconnected', error: '连不上微信，正在重试。' });
        await sleep(BACKOFF_MS[Math.min(fails++, BACKOFF_MS.length - 1)], undefined, { signal }).catch(() => undefined);
      } finally { clearTimeout(held); }
    }
  }

  function poll(s: ChannelSink, fresh = false) {
    session?.abort();
    session = new AbortController();
    s.setState({ state: 'connecting' });
    loop = run(s, session.signal, fresh);
  }

  async function newCode(s: ChannelSink, at: string, signal: AbortSignal): Promise<string> {
    const res = await fetch(url('ilink/bot/get_bot_qrcode?bot_type=3', at), {
      method: 'POST', signal: timeout(15_000, signal), headers: { ...headers(), 'Content-Type': 'application/json' }, body: JSON.stringify({ local_token_list: [] }),
    });
    if (!res.ok) throw new Error(`微信 get_bot_qrcode ${res.status}`);
    const qr = await res.json() as { qrcode: string; qrcode_img_content: string };
    s.setState({ state: 'needs_scan', qr: qr.qrcode_img_content });
    return qr.qrcode;
  }

  type Status = { status: string; bot_token?: string; ilink_bot_id?: string; baseurl?: string; ilink_user_id?: string; redirect_host?: string };
  async function waitScan(s: ChannelSink, signal: AbortSignal, first: string) {
    let at = opts.apiBase ?? API_BASE;
    let code = first;
    let fails = 0;
    while (!signal.aborted) {
      let st: Status;
      try {
        const res = await fetch(url(`ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(code)}`, at), { headers: headers(), signal: timeout(POLL_MS, signal) });
        if (!res.ok) throw new Error(`微信 get_qrcode_status ${res.status}`);
        st = await res.json() as Status;
        fails = 0;
      } catch (error) {
        if (signal.aborted) return;
        // 长轮询到点没动静，正常。
        if (!(error instanceof Error && error.name === 'TimeoutError')) {
          if (++fails >= SCAN_FAILS) throw error;
          log('等扫码时断了一下', error instanceof Error ? error.message : error);
          await sleep(1000, undefined, { signal }).catch(() => undefined);
        }
        continue;
      }
      if (!SCAN_STATUS.includes(st.status)) {
        log('扫码没成，微信回的是', st.status);
        s.setState({ state: creds ? 'needs_scan' : 'off', error: st.status === 'need_verifycode' ? '微信要核对手机上显示的数字，元还做不了这一步。' : `微信没让登录（${st.status}）。` });
        return;
      }
      if (st.status === 'expired') code = await newCode(s, at, signal);
      if (st.status === 'scaned_but_redirect' && st.redirect_host) at = `https://${st.redirect_host}`;
      if (st.status === 'confirmed') {
        creds = { token: st.bot_token ?? '', botId: st.ilink_bot_id ?? '', userId: st.ilink_user_id ?? '', baseUrl: st.baseurl || at };
        writeFileSync(credsPath(), JSON.stringify(creds), { mode: 0o600 });
        // 换了号，旧号的游标、打字票不能接着用。
        s.setCursor('');
        tickets.clear();
        s.bindOwner({ id: creds.userId, label: mask(creds.userId), chatId: creds.userId });
        poll(s, true);
        return;
      }
      if (st.status !== 'wait') await sleep(1000, undefined, { signal }).catch(() => undefined);
    }
  }

  // 没连过的退回「没配置」，那里有扫码登录；登录过期的留在扫码那页，那里能换一张。
  function noScan(s: ChannelSink, what: string, error: unknown) {
    log(what, error instanceof Error ? error.message : error);
    s.setState({ state: creds ? 'needs_scan' : 'off', error: '连不上微信，看看网络，再扫一次。' });
  }

  return {
    id: 'weixin',
    binding: 'scan',
    needsContext: true,
    async start(s) {
      sink = s;
      if (!existsSync(credsPath())) { s.setState({ state: 'off' }); return; }
      creds = JSON.parse(readFileSync(credsPath(), 'utf8')) as Creds;
      poll(s);
    },
    async stop() {
      abort.abort();
      session?.abort();
      scan?.abort();
      await loop;
    },
    async send(to, part) {
      if (part.kind !== 'text') throw new Error('微信不发文件');
      await post('ilink/bot/sendmessage', {
        msg: {
          from_user_id: '', to_user_id: to.chatId, client_id: randomUUID(), message_type: 2, message_state: 2,
          item_list: [{ type: ITEM.text, text_item: { text: part.text } }], context_token: to.contextToken,
        },
      }, timeout(15_000));
    },
    async typing(to, on) {
      let ticket = tickets.get(to.chatId);
      if (!ticket) {
        ticket = (await post<Reply & { typing_ticket?: string }>('ilink/bot/getconfig', { ilink_user_id: to.chatId, context_token: to.contextToken }, timeout(10_000))).typing_ticket ?? '';
        tickets.set(to.chatId, ticket);
      }
      await post('ilink/bot/sendtyping', { ilink_user_id: to.chatId, typing_ticket: ticket, status: on ? 1 : 2 }, timeout(10_000));
    },
    async login() {
      scan?.abort();
      scan = new AbortController();
      const s = started();
      const signal = AbortSignal.any([abort.signal, scan.signal]);
      let first: string;
      // 点「换一张」、取消或停掉时自己掐的，不算没成。
      try { first = await newCode(s, opts.apiBase ?? API_BASE, signal); } catch (error) { if (!signal.aborted) noScan(s, '要不到二维码', error); return; }
      void waitScan(s, signal, first).catch((error: unknown) => { if (!signal.aborted) noScan(s, '扫码没成', error); });
    },
    async logout() {
      scan?.abort();
      session?.abort();
      await loop;
      creds = undefined;
      rmSync(credsPath(), { force: true });
      started().setState({ state: 'off' });
    },
  };
}
