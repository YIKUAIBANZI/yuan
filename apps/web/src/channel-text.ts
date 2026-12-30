import type { ChannelState, ChannelView } from '@yuan/shared';

export type ChannelTone = 'ink' | 'warn' | 'no';
export type ChannelWord = { status: string; tone: ChannelTone; action: string | null };

/** 渠道状态 → 状态词 / 颜色 / 行尾动作词。connecting 按「在连」处理；paused 是主人断开的，密钥还在，不用再配。 */
export function channelWord(state: ChannelState, paused?: true): ChannelWord {
  switch (state) {
    case 'connected': return { status: '已连接', tone: 'ink', action: null };
    case 'disconnected': return { status: '连接已断开', tone: 'warn', action: '重新连接' };
    case 'needs_scan': return { status: '待扫码', tone: 'warn', action: '扫码' };
    case 'needs_binding': return { status: '待绑定', tone: 'warn', action: '绑定' };
    case 'connecting': return { status: '连接中', tone: 'ink', action: null };
    case 'off': return paused ? { status: '未连接', tone: 'no', action: '连接' } : { status: '未配置', tone: 'no', action: '配置' };
  }
}

/** 靠扫码连的：没有要填的密钥。 */
export const byScan = (c: ChannelView) => c.fields === undefined;
/** 靠扫码的还没登录过。连着的不算，不管知不知道是谁。 */
export const unlinked = (c: ChannelView) => byScan(c) && c.owner === null && c.state !== 'connected';
/** 接下来就是要一张码：没登录过的，和码过期了的。 */
export const wantsLogin = (c: ChannelView) => byScan(c) && (c.state === 'off' || (c.state === 'needs_scan' && !c.qr) || (c.state === 'disconnected' && unlinked(c)));

/** 一个渠道现在怎么说：靠扫码的没有「配置」这回事，没登录过也谈不上断开。 */
export const wordOf = (c: ChannelView): ChannelWord =>
  wantsLogin(c) && c.state !== 'needs_scan' ? { status: '未登录', tone: 'no', action: '扫码登录' } : channelWord(c.state, c.paused);

/** 6 位绑定码拆成 3+3 显示。 */
export const groupCode = (code: string): [string, string] => [code.slice(0, 3), code.slice(3)];

/** 元页里渠道的顺序（SPEC 第一章那句话的顺序）。core 给几个列几个，不自己补。 */
const ORDER: readonly ChannelView['id'][] = ['feishu', 'telegram', 'whatsapp', 'weixin'];
export const orderChannels = (list: ChannelView[]): ChannelView[] => [...list].sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id));

/** 设置里某个渠道那一页的页名。 */
export const channelPage = (id: string) => `channel:${id}`;
