// 用量页里的几张小表：一行一项，名字、条、占比、数；和分成四段的构成条。
import type { CSSProperties } from 'react';
import type { UsageResponse, UsageRow, UsageSplit } from '@yuan/shared';
import { amountOf, amountText, pctText, toneColor, type Unit } from './usage-format.ts';

type Item = Pick<UsageRow, 'key' | 'label' | 'tokens' | 'usd'> & { tone?: number };
const ROLES = 5;
const KINDS: [keyof UsageSplit, string][] = [['input', '输入'], ['cache_read', '缓存读'], ['cache_write', '缓存写'], ['output', '输出']];

/** 按当前单位从多到少；条长跟最多那行比。whole 是占比的分母，不给就是这几行之和。 */
export function Rows({ rows, unit, tone, whole, most: limit }: { rows: Item[]; unit: Unit; tone?: number; whole?: number; most?: number }) {
  const sorted = [...rows].sort((a, b) => amountOf(b, unit) - amountOf(a, unit));
  const sum = whole ?? sorted.reduce((n, r) => n + amountOf(r, unit), 0);
  const most = Math.max(...sorted.map(r => amountOf(r, unit)));
  return <ul className="usage-rows">
    {sorted.slice(0, limit).map(r => <li key={r.key} className="usage-row" data-key={r.key} style={{ '--c': r.tone === undefined && tone === undefined ? 'var(--brand)' : toneColor(r.tone ?? tone), '--w': most > 0 ? amountOf(r, unit) / most : 0 } as CSSProperties}>
      <span className="usage-row-name">{r.label}</span>
      <i className="usage-row-bar" aria-hidden="true" />
      <span className="usage-row-pct">{pctText(amountOf(r, unit), sum)}</span>
      <span className="usage-amount">{amountText(r, unit)}</span>
    </li>)}
  </ul>;
}

export function Roles({ rows, unit }: { rows: UsageRow[]; unit: Unit }) {
  if (rows.length === 0) return null;
  return <section className="usage-block usage-roles" aria-label="用在哪"><h3 className="usage-h">用在哪</h3><Rows rows={rows} unit={unit} most={ROLES} /></section>;
}

/** 输入、缓存读、缓存写、输出各占多少：一根条切四段，再小的段也留一条缝宽。 */
export function Split({ split, unit }: { split: UsageResponse['split']; unit: Unit }) {
  const parts = split[unit];
  if (!parts || KINDS.every(([k]) => parts[k] === 0)) return null;
  const title = unit === 'usd' ? '费用构成' : '词元构成';
  return <section className="usage-block usage-split" aria-label={title}>
    <h3 className="usage-h">{title}</h3>
    <div className="usage-split-bar" aria-hidden="true">
      {KINDS.map(([k], i) => parts[k] > 0 && <i key={k} style={{ '--w': parts[k], '--c': `var(--split-${i + 1})` } as CSSProperties} />)}
    </div>
    <ul className="usage-legend">
      {KINDS.map(([k, name], i) => <li key={k} style={{ '--c': `var(--split-${i + 1})` } as CSSProperties}>
        <span><i className="usage-swatch" />{name}</span><b className="usage-amount">{amountText({ tokens: parts[k], usd: parts[k] }, unit)}</b>
      </li>)}
    </ul>
  </section>;
}
