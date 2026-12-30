import { readFileSync } from 'node:fs';
import type { FormData, ProxyAgent } from 'undici';
import { askError, channelSecret, SecretRefused } from '../secrets.ts';
import type { RunSecurity } from '../secrets.ts';
import type { ChannelAdapter, ChannelSink, Incoming, OutPart, OutTarget } from './types.ts';

type TgFile = { file_id: string; file_name?: string };
type TgMessage = {
  message_id: number;
  chat: { id: number; type: string };
  from?: { id: number; username?: string };
  text?: string;
  caption?: string;
  photo?: TgFile[];
  document?: TgFile;
  voice?: TgFile;
  audio?: TgFile;
};
type TgUpdate = { update_id: number; message?: TgMessage };
class TgError extends Error {
  readonly code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}

const API_BASE = 'https://api.telegram.org';
const BACKOFF_MS = [1000, 2000, 5000, 10000];
const POLL_S = 30;
// 电脑睡醒后旧连接常是死的，不给超时要等 undici 默认的 300 秒才报错，这期间收不到消息。
const POLL_TIMEOUT_MS = (POLL_S + 15) * 1000;
const GETME_TIMEOUT_MS = 15000;
// 附件在收消息的循环里下：挂住了，后面的话全堵着。问地址和下载合起来只给这么久。
const DOWNLOAD_TIMEOUT_MS = 45_000;
// 认不出的 token 回 401，形状就不对的回 404。
const REFUSED = [401, 404];
// 醒着连续断这么久才报断开：短的抖动自己会好，不值得在对话里记一对断开/连上。
const DOWN_AFTER_MS = 120_000;
// 醒着时两次失败最多隔 10+15+45=70 秒，超过这个数就是机器睡过去了，睡着的时间不算断线。
const SLEPT_MS = 90_000;
// app.log 自己没有时间戳。
const log = (...args: unknown[]) => console.error(new Date().toLocaleString('sv'), '[telegram]', ...args);

function fetchVia(proxy: string | null): typeof fetch {
  let dispatcher: ProxyAgent | undefined;
  return (async (url: string, init?: object) => {
    // 没填 token 的不加载 undici。
    const undici = await import('undici');
    if (proxy) dispatcher ??= new undici.ProxyAgent(proxy);
    return undici.fetch(url, { ...init, dispatcher });
  }) as unknown as typeof fetch;
}

/** 存 token 之前先问一次 getMe：不认抛 SecretRefused。 */
export async function askTelegram(token: string, { proxy, apiBase = API_BASE }: { proxy: string | null; apiBase?: string }): Promise<void> {
  const res = await fetchVia(proxy)(`${apiBase}/bot${token}/getMe`, { signal: AbortSignal.timeout(GETME_TIMEOUT_MS) });
  const { ok, error_code, description } = await res.json() as { ok: boolean; error_code?: number; description?: string };
  if (ok) return;
  const why = `getMe ${error_code} ${description}`;
  throw REFUSED.includes(error_code ?? 0) ? new SecretRefused(why) : new Error(why);
}

/** 等一会儿再重试；停掉时立刻醒，不让断开和退出干等。 */
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done);
});

const mask = (s: string) => (s.length >= 6 ? `${s.slice(0, 2)}***${s.slice(-2)}` : `${s.slice(0, 1)}***${s.length > 1 ? s.slice(-1) : ''}`);

export function createTelegram(opts: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity; proxy: string | null; apiBase?: string; fetch?: typeof fetch }): ChannelAdapter {
  const base = opts.apiBase ?? API_BASE;
  const doFetch = opts.fetch ?? fetchVia(opts.proxy);
  const abort = new AbortController();
  const typingTimers = new Map<string, NodeJS.Timeout>();
  let token = '';
  let loop: Promise<void> = Promise.resolve();

  const call = <T>(method: string, body: Record<string, unknown>, timeoutMs?: number): Promise<T> =>
    post(method, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, timeoutMs);

  async function post<T>(method: string, init: { headers?: Record<string, string>; body: string | FormData }, timeoutMs?: number): Promise<T> {
    const signal = timeoutMs ? AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]) : abort.signal;
    const res = await doFetch(`${base}/bot${token}/${method}`, { method: 'POST', ...init, signal } as RequestInit);
    const json = await res.json() as { ok: boolean; result: T; error_code?: number; description?: string };
    if (!json.ok) throw new TgError(json.error_code ?? res.status, json.description ?? `Telegram ${method} 失败`);
    return json.result;
  }

  async function download(fileId: string): Promise<Uint8Array> {
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
    const { file_path } = await call<{ file_path: string }>('getFile', { file_id: fileId }, DOWNLOAD_TIMEOUT_MS);
    const res = await doFetch(`${base}/file/bot${token}/${file_path}`, { signal });
    if (!res.ok) throw new Error(`下载失败 ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async function toIncoming(m: TgMessage, sink: ChannelSink): Promise<Incoming> {
    const id = String(m.message_id);
    const picked: { file: TgFile; name: string }[] = [];
    if (m.photo?.length) picked.push({ file: m.photo[m.photo.length - 1] as TgFile, name: `photo-${id}.jpg` });
    if (m.document) picked.push({ file: m.document, name: m.document.file_name ?? `file-${id}` });
    if (m.voice) picked.push({ file: m.voice, name: `voice-${id}.ogg` });
    if (m.audio) picked.push({ file: m.audio, name: m.audio.file_name ?? `audio-${id}.mp3` });
    let text = m.text ?? m.caption ?? '';
    if (m.voice && !text) text = '[语音]';
    const from = m.from;
    const sender = String(from?.id ?? m.chat.id);
    const files: string[] = [];
    // 认主人在 Gateway，附件却在这里就落盘；不是主人的文件不下。
    for (const { file, name } of sink.isOwner(sender) ? picked : []) {
      // 一个附件下载失败不该让整条消息卡住；原文照收，文本里说一声。
      try { files.push(sink.saveInbox(name, await download(file.file_id))); } catch (error) {
        log('附件没下下来', askError(error, [token]));
        text += `${text ? '\n' : ''}[附件 ${name} 没收下来]`;
      }
    }
    return {
      channel: 'telegram', platformMsgId: `${m.chat.id}:${m.message_id}`, sender,
      senderLabel: from?.username ? `@${mask(from.username)}` : mask(String(from?.id ?? m.chat.id)),
      chatId: String(m.chat.id), text, files,
    };
  }

  async function run(sink: ChannelSink) {
    let connected = false;
    let everConnected = false;
    let down = false; // 报过断开、还没报连上
    let fails = 0;
    let since = 0;
    let lastFail = 0;
    let lastWhy = '';
    while (!abort.signal.aborted) {
      try {
        // 报过断开之后，要等长轮询真通了才说连上：getMe 通、长轮询不通时（比如另一个进程在用同一个 token）不来回跳。
        if (!connected) { await call('getMe', {}, GETME_TIMEOUT_MS); connected = everConnected = true; if (!down) sink.setState({ state: 'connected' }); }
        const cursor = sink.cursor();
        const updates = await call<TgUpdate[]>('getUpdates', { timeout: POLL_S, allowed_updates: ['message'], ...(cursor ? { offset: Number(cursor) } : {}) }, POLL_TIMEOUT_MS);
        if (fails > 0) {
          log(`恢复了：断了 ${Math.round((Date.now() - since) / 1000)} 秒，失败 ${fails} 次`);
          fails = 0;
          lastWhy = '';
        }
        if (down) { down = false; sink.setState({ state: 'connected' }); }
        for (const u of updates) {
          if (u.message?.chat.type === 'private') await sink.receive(await toIncoming(u.message, sink));
          sink.setCursor(String(u.update_id + 1));
        }
      } catch (error) {
        // 只看适配器自己的 abort：超时触发的中止不算被停。
        if (abort.signal.aborted) return;
        if (error instanceof TgError && REFUSED.includes(error.code)) {
          sink.setState({ state: 'disconnected', error: 'Telegram 不认这个 bot token', setup: true });
          return;
        }
        const why = askError(error, [token]);
        if (why !== lastWhy) log(why);
        lastWhy = why;
        connected = false;
        const now = Date.now();
        if (fails === 0 || now - lastFail > SLEPT_MS) since = now;
        lastFail = now;
        // 启动时就连不上的，第二次失败就报：主人正看着「连接中」。
        if (now - since >= DOWN_AFTER_MS || (!everConnected && fails > 0)) down = true;
        if (down) sink.setState({ state: 'disconnected', error: '连不上 Telegram，正在重试。' });
        await pause(BACKOFF_MS[Math.min(fails++, BACKOFF_MS.length - 1)] as number, abort.signal);
      }
    }
  }

  const action = (chatId: string) => call('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => undefined);

  return {
    id: 'telegram',
    binding: 'code',
    async start(sink) {
      const found = await channelSecret('telegram-bot-token', opts);
      if (!found) { sink.setState({ state: 'off' }); return; }
      token = found;
      sink.setState({ state: 'connecting' });
      loop = run(sink);
    },
    async stop() {
      abort.abort();
      for (const timer of typingTimers.values()) clearInterval(timer);
      typingTimers.clear();
      await loop;
    },
    async send(to: OutTarget, part: OutPart) {
      if (part.kind === 'text') {
        await call('sendMessage', { chat_id: to.chatId, text: part.text, parse_mode: 'HTML' });
        return;
      }
      const form = new (await import('undici')).FormData();
      form.set('chat_id', to.chatId);
      form.set('document', new Blob([readFileSync(part.path)]), part.name);
      await post('sendDocument', { body: form });
    },
    async typing(to, on) {
      clearInterval(typingTimers.get(to.chatId));
      typingTimers.delete(to.chatId);
      if (!on) return;
      await action(to.chatId);
      typingTimers.set(to.chatId, setInterval(() => void action(to.chatId), 4000).unref());
    },
    async react(to, platformMsgId, emoji) {
      // platformMsgId 是「chat.id:message_id」；Telegram 的 ❤ 不带 U+FE0F。
      await call('setMessageReaction', { chat_id: to.chatId, message_id: Number(platformMsgId.split(':').at(-1)), reaction: [{ type: 'emoji', emoji: emoji.replace(/\uFE0F/g, '') }] });
    },
  };
}
