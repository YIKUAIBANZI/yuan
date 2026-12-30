// 渠道的彩色图标，设置里认渠道用；气泡角上那枚单色小标记在 channel-mark。
import type { ChannelId } from '@yuan/shared';
import feishu from './logos/feishu.webp';
import telegram from './logos/telegram.svg';
import weixin from './logos/weixin.svg';
import whatsapp from './logos/whatsapp.svg';

const LOGOS: Record<ChannelId, string> = { feishu, telegram, weixin, whatsapp };
export const channelLogo = (id: ChannelId): string => LOGOS[id];
