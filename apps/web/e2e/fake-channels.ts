import type { ChannelId } from '@yuan/shared';
import type { ChannelAdapter, ChannelSink, Incoming, OutPart, OutTarget, StatePatch } from '../../core/src/channels/types.ts';
import type { ChannelFactory } from '../../core/src/channels/manager.ts';

export type FakeChannel = {
  id: ChannelId; sent: { to: OutTarget; part: OutPart }[];
  /** 报连接状态；core 的 ChannelManager 据此算看板上的样子。 */
  setState: (patch: StatePatch) => void;
  /** 主人账号绑定好（扫码渠道直接绑，6 位码渠道需先绑才算已连接）。 */
  bindOwner: (label: string) => void;
  /** 主人从这个渠道发来一句话；resolve 时已落盘。 */
  say: (text: string) => Promise<void>;
};

const OWNER = 'owner-1';
const BINDINGS: Record<ChannelId, 'code' | 'scan'> = { telegram: 'code', feishu: 'code', weixin: 'scan', whatsapp: 'scan' };

/** 四个内存假适配器：起来时都是 off，用例用句柄改状态、模拟主人发话、读 core 发出去的话。 */
export function fakeChannels(): { factories: ChannelFactory[]; channels: Record<ChannelId, FakeChannel> } {
  const channels = {} as Record<ChannelId, FakeChannel>;
  const factories = (Object.keys(BINDINGS) as ChannelId[]).map((id): ChannelFactory => {
    const handle: FakeChannel = {
      id, sent: [],
      setState: () => { throw new Error(`${id} 还没起`); },
      bindOwner: () => { throw new Error(`${id} 还没起`); },
      say: async () => { throw new Error(`${id} 还没起`); },
    };
    channels[id] = handle;
    return () => {
      const adapter: ChannelAdapter = {
        id, binding: BINDINGS[id],
        // 和真微信一样：主人来话里才有回话要带的 context_token，没开过口时看板上带 speak_first。
        ...(id === 'weixin' && { needsContext: true }),
        async start(sink: ChannelSink) {
          handle.setState = patch => sink.setState(patch);
          handle.bindOwner = label => sink.bindOwner({ id: OWNER, label, chatId: `chat-${id}` });
          let n = 0;
          handle.say = text => sink.receive({ channel: id, platformMsgId: `${id}-${++n}`, sender: OWNER, senderLabel: '主人', chatId: `chat-${id}`, text, files: [], ...(id === 'weixin' && { contextToken: `ctx-${n}` }) } satisfies Incoming);
          sink.setState({ state: 'off' });
        },
        async stop() {},
        async send(to, part) { handle.sent.push({ to, part }); },
        async login() { handle.setState({ state: 'needs_scan', qr: 'yuan-e2e-qr-payload' }); },
        async logout() { handle.setState({ state: 'off' }); },
      };
      return adapter;
    };
  });
  return { factories, channels };
}
