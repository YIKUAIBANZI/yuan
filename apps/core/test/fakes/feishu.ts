/**
 * 假飞书：假 WebSocket + 记录式假 client，不连外网。
 *
 *   const fs = fakeFeishu();
 *   createFeishu({ env: {...app id/secret}, wsFactory: fs.wsFactory, client: fs.client })
 *
 * 推事件（走真 EventDispatcher，返回 handler 的 Promise，可 await 看应答是否及时）：
 *   fs.emitText(chatId, text, { openId?, chatType?, messageId? })    // chatType 默认 'p2p'
 *   fs.emitImage(bytes, {...}) / fs.emitFile(name, bytes, {...}) / fs.emitAudio(bytes, {...})
 * 控制：
 *   fs.ready() / fs.reconnecting() / fs.reconnected() / fs.fail(err)   触发 SDK 的状态回调
 *   fs.downloadDelayMs = 3000                                          让下载变慢
 *   fs.failNextSend = true                                             下一次 message.create 抛错
 * 观察：
 *   fs.messages   message.create 发出的 { receive_id, msg_type, content(已解析) }
 *   fs.uploads    { kind: 'file'|'image', name?, bytes }
 *   fs.reactions  当前挂着的表情 { message_id, reaction_id }；fs.reactionLog 是 add/remove 历史
 *   fs.closed     ws.close() 是否被调用
 */
import { Readable } from 'node:stream';
import type { EventDispatcher } from '@larksuiteoapi/node-sdk';
import type { FeishuClient, FeishuWs, FeishuWsOpts } from '../../src/channels/feishu.ts';

type Who = { openId?: string; chatType?: string; messageId?: string };

export function fakeFeishu() {
  let dispatcher: EventDispatcher | undefined;
  let wsOpts: FeishuWsOpts | undefined;
  let seq = 0;
  const resources = new Map<string, Buffer>();
  const f = {
    downloadDelayMs: 0,
    failNextSend: false,
    closed: false,
    messages: [] as { receive_id: string; msg_type: string; content: Record<string, unknown> }[],
    uploads: [] as { kind: 'file' | 'image'; name?: string; bytes: Buffer }[],
    reactions: [] as { message_id: string; reaction_id: string }[],
    reactionLog: [] as string[],
  };
  const client: FeishuClient = {
      im: {
        message: {
          async create(p) {
            if (f.failNextSend) { f.failNextSend = false; throw new Error('feishu send failed'); }
            f.messages.push({ receive_id: p.data.receive_id, msg_type: p.data.msg_type, content: JSON.parse(p.data.content) });
            return {};
          },
        },
        file: { async create(p) { f.uploads.push({ kind: 'file', name: p.data.file_name, bytes: p.data.file }); return { file_key: `fk-${f.uploads.length}` }; } },
        image: { async create(p) { f.uploads.push({ kind: 'image', bytes: p.data.image }); return { image_key: `ik-${f.uploads.length}` }; } },
        messageResource: {
          async get(p) {
            if (f.downloadDelayMs) await new Promise((r) => setTimeout(r, f.downloadDelayMs));
            return { getReadableStream: () => Readable.from([resources.get(p.path.file_key) ?? Buffer.alloc(0)]) };
          },
        },
        messageReaction: {
          async create(p) {
            const reaction_id = `r-${++seq}`;
            f.reactions.push({ message_id: p.path.message_id, reaction_id });
            f.reactionLog.push(`add ${p.path.message_id} ${p.data.reaction_type.emoji_type}`);
            return { data: { reaction_id } };
          },
          async delete(p) {
            f.reactions = f.reactions.filter((r) => r.reaction_id !== p.path.reaction_id);
            f.reactionLog.push(`remove ${p.path.message_id}`);
            return {};
          },
        },
      },
  };
  const ws = {
    wsFactory(o: FeishuWsOpts): FeishuWs {
      wsOpts = o;
      return { start: (p) => { dispatcher = p.eventDispatcher; }, close: () => { f.closed = true; } };
    },
  };
  function emit(messageType: string, content: unknown, chatId: string, who: Who) {
    const message_id = who.messageId ?? `om_${++seq}`;
    return dispatcher?.invoke({
      schema: '2.0',
      header: { event_id: `ev-${seq}`, event_type: 'im.message.receive_v1', create_time: '0', token: '', app_id: 'a', tenant_key: 't' },
      event: {
        sender: { sender_id: { open_id: who.openId ?? 'ou_7c1234567890ab9f2a' }, sender_type: 'user' },
        message: { message_id, chat_id: chatId, chat_type: who.chatType ?? 'p2p', message_type: messageType, content: JSON.stringify(content) },
      },
    }) as Promise<unknown>;
  }
  return Object.assign(f, ws, { client, emit }, {
    ready: () => wsOpts?.onReady(),
    reconnecting: () => wsOpts?.onReconnecting(),
    reconnected: () => wsOpts?.onReconnected(),
    fail: (e: Error) => wsOpts?.onError(e),
    emitText(chatId: string, text: string, who: Who = {}) { return emit('text', { text }, chatId, who); },
    emitImage(bytes: Buffer, who: Who & { chatId?: string } = {}) { resources.set('img-key', bytes); return emit('image', { image_key: 'img-key' }, who.chatId ?? 'oc_1', who); },
    emitFile(name: string, bytes: Buffer, who: Who & { chatId?: string } = {}) { resources.set('file-key', bytes); return emit('file', { file_key: 'file-key', file_name: name }, who.chatId ?? 'oc_1', who); },
    emitAudio(bytes: Buffer, who: Who & { chatId?: string } = {}) { resources.set('aud-key', bytes); return emit('audio', { file_key: 'aud-key' }, who.chatId ?? 'oc_1', who); },
  });
}
export type FakeFeishu = ReturnType<typeof fakeFeishu>;
