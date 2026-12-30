// 设置 → 渠道：各渠道连没连（点一行推进它的页）；主动找你时先发哪个（拖着排）。
import { useState } from 'react';
import type { ChannelId, ChannelView, NotifyResponse } from '@yuan/shared';
import { useDragOrder } from '../brain.tsx';
import { channelLogo } from '../channel-logo.ts';
import { channelPage, channelWord, orderChannels, wantsLogin, wordOf } from '../channel-text.ts';
import { Icon } from '../icon.tsx';
import { ChannelDetail, channelAction, channelLogin } from './channel-page.tsx';
import { Logo } from './logo.tsx';
import { Entry, Group } from './parts.tsx';
import type { SettingsContext, SettingsNav } from './sheet.tsx';
import { NOTIFY_API, UNCONFIRMED, useSettings } from './use-settings.ts';

export const CHANNEL_ITEMS = { notify: '消息发送顺序' };

export function ChannelsSection({ ctx, nav }: { ctx: SettingsContext; nav: SettingsNav }) {
  const [busy, setBusy] = useState<ChannelId | null>(null);
  // 没收到确认时手上的那份视图，和详情页一个用法。
  const [unsure, setUnsure] = useState<ChannelView | null>(null);
  const reconnect = async (c: ChannelView) => {
    setBusy(c.id); setUnsure(null);
    const view = await channelAction(ctx.read, c.id, 'reconnect');
    if (view) ctx.mergeChannel(view); else setUnsure(c);
    setBusy(null);
  };
  return <div className="set-groups">
    <Group label="渠道"><ul className="set-rows">{orderChannels(ctx.channels).map(c => {
      const word = busy === c.id ? channelWord('connecting') : wordOf(c);
      const lost = unsure === c;
      const open = () => nav.push(channelPage(c.id));
      // 行尾那一下当场就做：要扫码的一边进它的页，一边已经去要码了。
      const act = () => {
        if (wantsLogin(c)) { open(); void channelLogin(ctx.read, c, ctx.mergeChannel); }
        else if (c.state === 'disconnected' || c.paused) void reconnect(c);
        else open();
      };
      return <Entry key={c.id} data-channel={c.id} data-state={c.state} logo={channelLogo(c.id)} name={c.label} line={lost ? UNCONFIRMED : word.status} warn={lost || word.tone === 'warn'} onOpen={open}
        action={word.action && <button type="button" className="btn btn-soft entry-act" aria-label={`${word.action} ${c.label}`} onClick={act}>{word.action}</button>} />;
    })}</ul></Group>
    <Notify ctx={ctx} />
  </div>;
}

export function ChannelPage({ ctx, page, nav }: { ctx: SettingsContext; page: string; nav: SettingsNav }) {
  const channel: ChannelView | undefined = ctx.channels.find(c => channelPage(c.id) === page);
  return channel ? <ChannelDetail channel={channel} read={ctx.read} merge={ctx.mergeChannel} onBack={nav.back} /> : null;
}

function Notify({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, set, send } = useSettings<NotifyResponse>(ctx.read, NOTIFY_API, ctx.stamp);
  const order = data?.channels.map(c => c.id) ?? [];
  const drag = useDragOrder(order, next => {
    // 先按拖完的样子摆好再告诉 core。
    if (data) set({ ...data, channels: next.flatMap(id => data.channels.filter(c => c.id === id)) });
    void send(`${NOTIFY_API}/channels`, 'PUT', { order: next });
  });
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  if (data.channels.length < 2) return null;
  return <Group title={CHANNEL_ITEMS.notify} className="notify-order" setting="notify">
    <ol className="set-rows brain-order" data-dragging={drag.active ? '' : undefined}>
      {data.channels.map((c, i) => <li key={c.id} className="brain-row order-row" data-channel={c.id} {...drag.row(c.id, i)}>
        <span className="brain-main" tabIndex={0} aria-label={c.label} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown">
          <span className="brain-index"><span>{i + 1}</span><Icon name="grip" /></span>
          <Logo src={channelLogo(c.id)} name={c.label} size="xs" />
          <span className="brain-name">{c.label}</span>
        </span>
      </li>)}
    </ol>
  </Group>;
}
