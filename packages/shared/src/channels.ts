// 话从哪来、回到哪去。web 是看板自己。
export const VIAS = ['web', 'telegram', 'feishu', 'whatsapp', 'weixin'] as const;
export type Via = (typeof VIAS)[number];
export const isVia = (s: unknown): s is Via => typeof s === 'string' && (VIAS as readonly string[]).includes(s);
export const CHANNEL_IDS = ['telegram', 'feishu', 'whatsapp', 'weixin'] as const;
export type ChannelId = (typeof CHANNEL_IDS)[number];
export const VIA_LABELS: Record<Via, string> = { web: '看板', telegram: 'Telegram', feishu: '飞书', whatsapp: 'WhatsApp', weixin: '微信' };

// off 没配置；needs_binding 等主人发 6 位码；needs_scan 等扫码（含会话过期）
export type ChannelState = 'off' | 'connecting' | 'needs_binding' | 'needs_scan' | 'connected' | 'disconnected';
export type ChannelView = {
  id: ChannelId;
  label: string;
  state: ChannelState;
  owner: string | null; // 已打码
  bind_code?: string;
  qr?: string; // 二维码承载的文本，前端画
  error?: string;
  /** 靠密钥连的（Telegram、飞书）：要填哪几格，每格都是密钥；PUT /api/channels/:id/secrets 收。 */
  fields?: { id: string; label: string }[];
  /** 这几格去哪拿的网页。 */
  url?: string;
  /** 没配好（没填过，或被平台拒了）：输入框直接摊开；没有就收着，点「更换密钥」才出来。 */
  setup?: true;
  /** 主人断开的、密钥还在（state 是 off）：不摊输入框，点「连接」走 POST reconnect。 */
  paused?: true;
  /** 靠扫码连的、还没连过：点一下走 POST login 出二维码。 */
  login?: true;
  /** 主人得先在那边说一句，元才发得过去（微信），而他还没说。 */
  speak_first?: true;
};
export type ChannelsResponse = { channels: ChannelView[]; last_via: Via | null };
export type ChannelStreamEvent = { type: 'channel.updated'; data: ChannelView };

/** reactions：能在主人那条来话上点表情；不能的由发送器把表情当一句话发。 */
export type ChannelCaps = { files: boolean; maxChars: number; typing: 'typing' | 'reaction' | 'none'; format: 'markdown' | 'html' | 'whatsapp' | 'plain'; reactions: boolean };
export const CHANNEL_CAPS: Record<Via, ChannelCaps> = {
  web: { files: true, maxChars: Infinity, typing: 'none', format: 'markdown', reactions: true },
  telegram: { files: true, maxChars: 4096, typing: 'typing', format: 'html', reactions: true },
  feishu: { files: true, maxChars: 4000, typing: 'reaction', format: 'markdown', reactions: true },
  whatsapp: { files: true, maxChars: 4000, typing: 'typing', format: 'whatsapp', reactions: true },
  weixin: { files: false, maxChars: 2000, typing: 'typing', format: 'plain', reactions: false },
};

/** 元「只是应一声」时能点在主人那句上的表情。 */
export const REACTIONS = ['👍', '👌', '❤️', '🎉'] as const;
export type Reaction = (typeof REACTIONS)[number];
// 模型写 ❤ 还是 ❤️ 不定（差一个 U+FE0F），比的时候都去掉。
const bare = (s: string) => s.replace(/\uFE0F/g, '');
/** 整句只是一个允许的表情就返回它，否则 null。 */
export function asReaction(text: string): Reaction | null {
  const t = bare(text.trim());
  return REACTIONS.find((r) => bare(r) === t) ?? null;
}

/** 看板对话里的灰字：换渠道、哪儿都没发出去、断开、连上。代码写死的话，不经模型。 */
export type ChatSysLine = { id: string; turn_id: string | null; text: string; created_at: string };
export type ChatSysEvent = { type: 'chat.sys'; data: ChatSysLine };

/** outbox 里 channel_send 的载荷。text 是元的原话（Markdown），渲染、切段、换渠道都在发送器里做。
 * react_to：主人那条来话的 inbound id；有它时 text 就是要点在那句上的表情。 */
export type ChannelSendPayload = { via: Via; text: string; files: string[]; proactive: boolean; turn_id: string | null; react_to?: string };
