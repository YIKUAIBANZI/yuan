import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import type { Domain, EventDispatcher } from '@larksuiteoapi/node-sdk';
import type { Readable } from 'node:stream';
import { channelSecret, SecretRefused } from '../secrets.ts';
import type { RunSecurity } from '../secrets.ts';
import type { Reaction } from '@yuan/shared';
import type { ChannelAdapter, ChannelSink, Incoming, OutPart, OutTarget } from './types.ts';

// SDK 的类型太大，这里只写用到的几个口子；真对象在默认工厂里强转进来。
export type FeishuWs = { start(p: { eventDispatcher: EventDispatcher }): Promise<void> | void; close(): void };
export type FeishuWsOpts = { appId: string; appSecret: string; domain: string | Domain; onReady(): void; onReconnecting(): void; onReconnected(): void; onError(e: Error): void };
export type FeishuClient = {
  im: {
    message: { create(p: { params: { receive_id_type: 'chat_id' }; data: { receive_id: string; msg_type: string; content: string } }): Promise<unknown> };
    file: { create(p: { data: { file_type: 'stream'; file_name: string; file: Buffer } }): Promise<{ file_key?: string } | null> };
    image: { create(p: { data: { image_type: 'message'; image: Buffer } }): Promise<{ image_key?: string } | null> };
    messageResource: { get(p: { params: { type: 'image' | 'file' }; path: { message_id: string; file_key: string } }): Promise<{ getReadableStream(): Readable }> };
    messageReaction: {
      create(p: { path: { message_id: string }; data: { reaction_type: { emoji_type: string } } }): Promise<{ data?: { reaction_id?: string } }>;
      delete(p: { path: { message_id: string; reaction_id: string } }): Promise<unknown>;
    };
  };
};

type MessageEvent = {
  sender: { sender_id?: { open_id?: string } };
  message: { message_id: string; chat_id: string; chat_type: string; message_type: string; content: string };
};

// 平台要求 3 秒内应答；下载附件超过这个时间就先收文字。
const DOWNLOAD_BUDGET_MS = 2000;
const ASK_TIMEOUT_MS = 15_000;
// 飞书的表情名（大小写敏感）。
const EMOJI_TYPES: Record<Reaction, string> = { '👍': 'THUMBSUP', '👌': 'OK', '❤️': 'HEART', '🎉': 'PARTY' };
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const log = (...args: unknown[]) => console.error('[feishu]', ...args);
const mask = (id: string) => (id.length > 8 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id);

/** 存之前拿这对去换一次 tenant_access_token：不认抛 SecretRefused。不认时 HTTP 也是 200，要看 code。 */
export async function askFeishu(appId: string, appSecret: string, { apiBase = 'https://open.feishu.cn' }: { apiBase?: string } = {}): Promise<void> {
  const res = await fetch(`${apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app_id: appId, app_secret: appSecret }), signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`tenant_access_token ${res.status}`);
  const { code, msg } = await res.json() as { code: number; msg?: string };
  if (code !== 0) throw new SecretRefused(`tenant_access_token ${code} ${msg}`);
}

async function readAll(stream: Readable): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export function createFeishu(opts: {
  env: NodeJS.ProcessEnv;
  runSecurity?: RunSecurity;
  domain?: string;
  wsFactory?: (o: FeishuWsOpts) => FeishuWs;
  client?: FeishuClient;
}): ChannelAdapter {
  let ws: FeishuWs | undefined;
  let stopped = false;
  let client: FeishuClient | undefined = opts.client;
  let inbox: Promise<unknown> = Promise.resolve();
  const reactions = new Map<string, { messageId: string; reactionId: string }>();

  async function toIncoming(event: MessageEvent, sink: ChannelSink): Promise<Incoming> {
    const { message } = event;
    const open = event.sender.sender_id?.open_id ?? '';
    const content = JSON.parse(message.content) as { text?: string; image_key?: string; file_key?: string; file_name?: string };
    let text = '';
    let attach: { key: string; type: 'image' | 'file'; name: string } | undefined;
    if (message.message_type === 'text') text = content.text ?? '';
    else if (message.message_type === 'image' && content.image_key) attach = { key: content.image_key, type: 'image', name: `image-${message.message_id}.png` };
    else if (message.message_type === 'file' && content.file_key) attach = { key: content.file_key, type: 'file', name: content.file_name ?? `file-${message.message_id}` };
    else if (message.message_type === 'audio' && content.file_key) { text = '[语音]'; attach = { key: content.file_key, type: 'file', name: `audio-${message.message_id}.opus` }; }
    else text = `[暂不支持的消息类型 ${message.message_type}]`;

    const files: string[] = [];
    // 认主人在 Gateway，附件却在这里就落盘；不是主人的文件不下。
    if (attach && sink.isOwner(open)) {
      const a = attach;
      const pull = (async () => {
        const res = await (client as FeishuClient).im.messageResource.get({ params: { type: a.type }, path: { message_id: message.message_id, file_key: a.key } });
        return sink.saveInbox(a.name, await readAll(res.getReadableStream()));
      })();
      const late = Symbol('late');
      const got = await Promise.race([pull, new Promise<typeof late>((r) => setTimeout(() => r(late), DOWNLOAD_BUDGET_MS).unref())]).catch((error) => {
        log('附件没下下来', error instanceof Error ? error.message : error);
        return null;
      });
      if (typeof got === 'string') files.push(got);
      else {
        if (got === late) pull.catch(() => undefined);
        text += `${text ? '\n' : ''}[附件 ${a.name} 没收下来]`;
      }
    }
    return {
      channel: 'feishu', platformMsgId: message.message_id, sender: open, senderLabel: mask(open),
      chatId: message.chat_id, text, files,
    };
  }

  return {
    id: 'feishu',
    binding: 'code',
    async start(sink) {
      const appId = await channelSecret('feishu-app-id', opts);
      const appSecret = await channelSecret('feishu-app-secret', opts);
      if (!appId || !appSecret) { sink.setState({ state: 'off' }); return; }
      const { Client, Domain, EventDispatcher, LoggerLevel, WSClient } = await import('@larksuiteoapi/node-sdk');
      // 读钥匙串、加载 SDK 时就被断开了：stop 那会儿还没有长连接可关，这里不能再连。
      if (stopped) return;
      const domain = opts.domain ?? Domain.Feishu;
      client ??= new Client({ appId, appSecret, domain }) as unknown as FeishuClient;
      const dispatcher = new EventDispatcher({}).register({
        'im.message.receive_v1': async (data: unknown) => {
          const event = data as MessageEvent;
          if (event.message.chat_type !== 'p2p') return;
          // SDK 不等上一条处理完就派下一条：附件各下各的，交给元排队，紧跟着的「看这张」不能抢到图前面。
          const turn = Promise.all([toIncoming(event, sink), inbox]).then(([msg]) => sink.receive(msg));
          inbox = Promise.allSettled([inbox, turn]);
          await turn;
        },
      });
      const wsOpts: FeishuWsOpts = {
        appId, appSecret, domain,
        onReady: () => sink.setState({ state: 'connected' }),
        onReconnecting: () => sink.setState({ state: 'disconnected', error: '飞书连接断了，正在重连。' }),
        onReconnected: () => sink.setState({ state: 'connected' }),
        onError: (e) => { log(e.message); sink.setState({ state: 'disconnected', error: '连不上飞书，检查 App ID / Secret 和网络。' }); },
      };
      ws = (opts.wsFactory ?? ((o) => new WSClient({ ...o, loggerLevel: LoggerLevel.error }) as unknown as FeishuWs))(wsOpts);
      sink.setState({ state: 'connecting' });
      await ws.start({ eventDispatcher: dispatcher });
    },
    async stop() {
      stopped = true;
      ws?.close();
      ws = undefined;
      reactions.clear();
    },
    async send(to: OutTarget, part: OutPart) {
      const im = (client as FeishuClient).im;
      const create = (msg_type: string, content: unknown) =>
        im.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: to.chatId, msg_type, content: JSON.stringify(content) } });
      if (part.kind === 'text') {
        await create('interactive', { config: { wide_screen_mode: true }, elements: [{ tag: 'markdown', content: part.text }] });
        return;
      }
      const bytes = readFileSync(part.path);
      if (IMAGE_EXT.has(extname(part.name).toLowerCase())) {
        const up = await im.image.create({ data: { image_type: 'message', image: bytes } });
        await create('image', { image_key: up?.image_key });
        return;
      }
      const up = await im.file.create({ data: { file_type: 'stream', file_name: part.name, file: bytes } });
      await create('file', { file_key: up?.file_key });
    },
    async typing(to, on, replyTo) {
      const im = (client as FeishuClient).im;
      const prev = reactions.get(to.chatId);
      if (prev) {
        reactions.delete(to.chatId);
        await im.messageReaction.delete({ path: { message_id: prev.messageId, reaction_id: prev.reactionId } }).catch((error) => log('撤表情失败', error instanceof Error ? error.message : error));
      }
      if (!on || !replyTo) return;
      const res = await im.messageReaction.create({ path: { message_id: replyTo }, data: { reaction_type: { emoji_type: 'OnIt' } } });
      if (res.data?.reaction_id) reactions.set(to.chatId, { messageId: replyTo, reactionId: res.data.reaction_id });
    },
    // 回应的表情不进 reactions：那里是「OnIt」，轮结束时会被撤掉。
    async react(_to, platformMsgId, emoji) {
      await (client as FeishuClient).im.messageReaction.create({ path: { message_id: platformMsgId }, data: { reaction_type: { emoji_type: EMOJI_TYPES[emoji] } } });
    },
  };
}
