// 设置 → 渠道：各渠道连没连（点一行推进它的页）；做长活时怎么跟你说（三段示例，点哪段就是哪种）；主动找你时先发哪个（拖着排）。
import type { NotifyResponse, ReportMode, ReportOption } from '@yuan/shared';
import { Channels } from '../agent-pane.tsx';
import { useDragOrder } from '../brain.tsx';
import { ChannelDetail } from '../channel-detail.tsx';
import { ChannelGlyph } from '../channel-mark.tsx';
import { channelPage, orderChannels } from '../channel-text.ts';
import { Icon } from '../icon.tsx';
import { Group } from './parts.tsx';
import type { SettingsContext, SettingsNav } from './sheet.tsx';
import { useSettings } from './use-settings.ts';

const API = '/api/settings/notify';
export const CHANNEL_ITEMS = { report: '长任务汇报', notify: '消息发送顺序' };

export function ChannelsSection({ ctx, nav }: { ctx: SettingsContext; nav: SettingsNav }) {
  return <div className="set-groups">
    <Channels list={orderChannels(ctx.channels)} read={ctx.read} merge={ctx.mergeChannel} open={id => nav.push(channelPage(id))} />
    <Notify ctx={ctx} />
  </div>;
}

export function ChannelPage({ ctx, page, nav }: { ctx: SettingsContext; page: string; nav: SettingsNav }) {
  const channel = ctx.channels.find(c => channelPage(c.id) === page);
  return channel ? <ChannelDetail channel={channel} read={ctx.read} merge={ctx.mergeChannel} onBack={nav.back} /> : null;
}

function Notify({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, set, send } = useSettings<NotifyResponse>(ctx.read, API, ctx.stamp);
  const order = data?.channels.map(c => c.id) ?? [];
  const drag = useDragOrder(order, next => {
    // 先按拖完的样子摆好再告诉 core。
    if (data) set({ ...data, channels: next.flatMap(id => data.channels.filter(c => c.id === id)) });
    void send(`${API}/channels`, 'PUT', { order: next });
  });
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  const pick = (mode: ReportMode) => {
    if (mode === data.report.mode) return;
    set({ ...data, report: { ...data.report, mode } });
    void send(`${API}/report`, 'PUT', { mode });
  };
  return <>
    <section className="set-group" aria-label={CHANNEL_ITEMS.report} data-setting="report">
      <div className="set-group-head"><h3 className="set-group-title">{CHANNEL_ITEMS.report}</h3></div>
      <div className="reports" role="radiogroup" aria-label="汇报方式">
        {data.report.options.map(o => <Sample key={o.id} option={o} on={o.id === data.report.mode} onPick={() => pick(o.id)} />)}
      </div>
    </section>
    {data.channels.length > 1 && <Group title={CHANNEL_ITEMS.notify} className="notify-order" setting="notify">
      <ol className="set-rows brain-order" data-dragging={drag.active ? '' : undefined}>
        {data.channels.map((c, i) => <li key={c.id} className="brain-row order-row" data-channel={c.id} {...drag.row(c.id, i)}>
          <span className="brain-main" tabIndex={0} aria-label={c.label} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown">
            <span className="brain-index"><span>{i + 1}</span><Icon name="grip" /></span>
            <ChannelGlyph id={c.id} size={16} />
            <span className="brain-name">{c.label}</span>
          </span>
        </li>)}
      </ol>
    </Group>}
  </>;
}

/** 一种汇报方式长什么样：一小段对话，元说的那几句就是这一档会发的。 */
function Sample({ option, on, onPick }: { option: ReportOption; on: boolean; onPick: () => void }) {
  return <button type="button" className="report" role="radio" aria-checked={on} data-mode={option.id} onClick={onPick}>
    <span className="report-talk" aria-hidden="true">
      {option.sample.map(line => <span key={line} className="report-bubble">{line}</span>)}
      {option.sample.length === 0 && <span className="report-quiet" />}
    </span>
    <span className="report-label"><span className="report-check"><Icon name="check" /></span>{option.label}</span>
  </button>;
}
