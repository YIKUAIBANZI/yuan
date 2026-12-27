import type { Via } from '@yuan/shared';
import { VIA_LABELS } from '@yuan/shared';

const SHAPES: Record<Exclude<Via, 'web'>, string[]> = {
  telegram: ['M10.6 1.6 1.3 5.3l2.9 1.1 1 3.3 1.7-2 2.5 1.9z', 'M4.2 6.4 10.6 1.6'],
  feishu: ['M1.4 10.4C2 6 5 2.4 10.6 1.6 10.4 6 7.6 8.6 3.6 8.6', 'M1.4 10.4 7 4.8'],
  whatsapp: ['M6.1 1.5a4.5 4.5 0 0 0-3.9 6.7l-.7 2.4 2.5-.6A4.5 4.5 0 1 0 6.1 1.5z', 'M4.6 4.5c0 1.7 1.3 3 3 3'],
  weixin: ['M7.9 4.3C7.6 2.8 6.2 1.7 4.5 1.7 2.6 1.7 1 3 1 4.7c0 .9.5 1.8 1.3 2.3L2 8.3l1.5-.8', 'M8 5.1c-1.7 0-3 1.1-3 2.5s1.3 2.5 3 2.5c.3 0 .6 0 .9-.1l1.2.6-.2-1.1c.7-.5 1.1-1.1 1.1-1.9 0-1.4-1.3-2.5-3-2.5z'],
};

/** 渠道图形本身，元页和渠道详情用，尺寸自定。 */
export function ChannelGlyph({ id, size }: { id: Exclude<Via, 'web'>; size: number }) {
  return <svg viewBox="0 0 12 12" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="ch-glyph">
    {SHAPES[id].map(d => <path key={d} d={d} />)}
  </svg>;
}

/** 气泡角上的渠道标记。from = 主人从这个渠道发来；to = 元发往（或主动发到）这个渠道。看板自己的消息不画。 */
export function ChannelMark({ via, dir }: { via: Via | string | undefined; dir: 'from' | 'to' }) {
  if (!via || via === 'web' || !(via in SHAPES)) return null;
  const id = via as Exclude<Via, 'web'>;
  const title = dir === 'from' ? `从${VIA_LABELS[id]}来` : `发往${VIA_LABELS[id]}`;
  return <span className="channel-mark" data-dir={dir} title={title} role="img" aria-label={title}>
    <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {SHAPES[id].map(d => <path key={d} d={d} />)}
    </svg>
  </span>;
}
