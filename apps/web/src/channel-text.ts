import type { ChannelState, ChannelView } from '@yuan/shared';

export type ChannelTone = 'ink' | 'warn' | 'no';
export type ChannelWord = { status: string; tone: ChannelTone; action: string | null };

/** 渠道状态 → 状态词 / 颜色 / 行尾动作词。connecting 按「在连」处理。 */
export function channelWord(state: ChannelState): ChannelWord {
  switch (state) {
    case 'connected': return { status: '已连接', tone: 'ink', action: '断开' };
    case 'disconnected': return { status: '连接已断开', tone: 'warn', action: '重新连接' };
    case 'needs_scan': return { status: '待扫码', tone: 'warn', action: '扫码' };
    case 'needs_binding': return { status: '待绑定', tone: 'warn', action: '绑定' };
    case 'connecting': return { status: '连接中', tone: 'warn', action: null };
    case 'off': return { status: '未配置', tone: 'no', action: '配置' };
  }
}

/** 6 位绑定码拆成 3+3 显示。 */
export const groupCode = (code: string): [string, string] => [code.slice(0, 3), code.slice(3)];

/** 元页里渠道的顺序（SPEC 第一章那句话的顺序）。core 给几个列几个，不自己补。 */
const ORDER: readonly ChannelView['id'][] = ['feishu', 'telegram', 'whatsapp', 'weixin'];
export const orderChannels = (list: ChannelView[]): ChannelView[] => [...list].sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id));

/** 任务页「待你确认」最前面放的：掉线的渠道。 */
export const offline = (list: ChannelView[]): ChannelView[] => orderChannels(list).filter(c => c.state === 'disconnected');

/** 设置里某个渠道那一页的页名。 */
export const channelPage = (id: string) => `channel:${id}`;
