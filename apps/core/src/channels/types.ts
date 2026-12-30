import type { ChannelId, ChannelState, Reaction } from '@yuan/shared';

/** 平台来的一条私聊。适配器在边界验一次，Gateway 以后信这个形状。 */
export type Incoming = {
  channel: ChannelId;
  /** 平台消息号；Gateway 按 (channel, platformMsgId) 去重，挡平台重推。 */
  platformMsgId: string;
  /** 平台账号 id，原样，不脱敏；认主人用。 */
  sender: string;
  /** 给看板显示的账号，已脱敏（138****2204、@b***z、ou_7c…9f2a、wxid_a…x9）。 */
  senderLabel: string;
  /** 回复发去的会话。 */
  chatId: string;
  text: string;
  /** 适配器已经用 saveInbox 存进 workspace/inbox/ 的文件，绝对路径。 */
  files: string[];
  /** 微信：回复必须带上来话的 context_token。 */
  contextToken?: string;
};

/** 发往哪里。chatId、contextToken 由 Gateway 从绑定里取，适配器不自己记。 */
export type OutTarget = { chatId: string; contextToken?: string };

/** 一段已经按平台渲染、切好的话，或一个文件。适配器只管发，不再切、不再转格式。 */
export type OutPart = { kind: 'text'; text: string } | { kind: 'file'; path: string; name: string };

/** setup：密钥被平台拒了，看板直接摊开输入框。 */
export type StatePatch = { state: ChannelState; error?: string; qr?: string; setup?: true };

/** Gateway 交给适配器的口子。 */
export interface ChannelSink {
  /** 落盘以后才 resolve。适配器等它 resolve 了再确认平台、再推进游标。 */
  receive(msg: Incoming): Promise<void>;
  /** 连接状态变了就报；qr 是要显示的二维码原文（看板和命令行各自画）。 */
  setState(patch: StatePatch): void;
  /** 扫码登录成功：扫码的号就是主人（微信、WhatsApp）。 */
  bindOwner(owner: { id: string; label: string; chatId: string }): void;
  /** 平台游标（Telegram update_id、微信 get_updates_buf）。core 重启后从这里续。 */
  cursor(): string | null;
  setCursor(value: string): void;
  /** 平台登录态（微信 bot token、WhatsApp 会话）放 secrets/<channel>/，沙盒读不到。 */
  readonly secretsDir: string;
  /** 这个平台账号是不是已绑定的主人；没绑定一律不是。适配器下载附件前先问，陌生人的文件不落盘。 */
  isOwner(sender: string): boolean;
  /** 存一个收到的文件进 workspace/inbox/，返回绝对路径。 */
  saveInbox(name: string, bytes: Uint8Array): string;
}

export interface ChannelAdapter {
  readonly id: ChannelId;
  /** 绑定方式：code 是看板里的 6 位码（Telegram、飞书），scan 是扫码（微信、WhatsApp）。 */
  readonly binding: 'code' | 'scan';
  /** 要拿着主人来话里的 context_token 才发得出去（微信）：主人还没开过口时算发不到，换别的渠道。 */
  readonly needsContext?: true;
  /** 起连接、起轮询。凭据不全就 setState({state:'off'}) 后返回，不抛。 */
  start(sink: ChannelSink): Promise<void>;
  stop(): Promise<void>;
  /** 发失败就抛；换渠道、重试、灰字都是发送器的事。 */
  send(to: OutTarget, part: OutPart): Promise<void>;
  /** 打字中；飞书在来话上加表情代替，所以要 platformMsgId。 */
  typing?(to: OutTarget, on: boolean, replyTo?: string): Promise<void>;
  /** 在主人那条来话上点表情；没有这个口子的渠道由发送器改发文字。失败就抛。 */
  react?(to: OutTarget, platformMsgId: string, emoji: Reaction): Promise<void>;
  /** 扫码渠道：要一张新码（看板「换一张」、命令行 login）。 */
  login?(): Promise<void>;
  /** 看板「断开」：登出并清掉 secrets/<channel>/ 下的登录态。 */
  logout?(): Promise<void>;
}
