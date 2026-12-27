// 用量 → 花费 / 词元：同一页，只是按美元还是按词元算。上面总数和每家、每天的线；下面合计、钱或词元分在哪、明细表。
import { useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { UsageResponse, UsageSplit } from '@yuan/shared';
import { Segmented } from '../segmented.tsx';
import { Group } from './parts.tsx';
import { UsageChart } from './usage-chart.tsx';
import { countText, isHourly, pctText, tokenText, toneColor, usdAxis, usdText } from './usage-format.ts';

export type SpendMode = 'usd' | 'tokens';
type Amount = { tokens: number; usd: number | null };
const SPLIT: readonly (readonly [keyof UsageSplit, string])[] = [['input', '输入'], ['cache_read', '缓存读'], ['cache_write', '缓存写'], ['output', '输出']];
const FOLD = 8;

export function Spend({ data, mode, chartKey }: { data: UsageResponse; mode: SpendMode; chartKey: string }) {
  const usd = mode === 'usd';
  const amount = (x: Amount) => usd ? x.usd ?? 0 : x.tokens;
  const main = (x: Amount) => usd ? usdText(x.usd) : tokenText(x.tokens);
  const { total, families, split } = data;
  const whole = amount(total);
  const sub = [countText(total.turns, total.tickets), usd && total.unpriced_tokens > 0 && `${tokenText(total.unpriced_tokens)} 词元无单价`].filter(Boolean).join(' · ');
  const parts = usd ? split.usd : split.tokens;
  const per = `${isHourly(data.buckets[0] ?? '') ? '每小时' : '每天'}${usd ? '花费' : '词元'}`;

  return <>
    <Group label={usd ? '花费' : '词元'} className="usage-head">
      <div className="usage-sum">
        <p className="usage-big">
          <span className="usage-num">{main(total)}</span>
          {usd && total.estimated && <span className="usage-tag">估算</span>}
        </p>
        {sub && <p className="usage-sub">{sub}</p>}
        {families.length > 0 && <ul className="usage-families">
          {families.map(f => <li key={f.id} className="usage-family" style={{ '--c': toneColor(f.tone) } as CSSProperties}>
            <span className="usage-family-line">
              <i className="usage-swatch" />
              <span className="usage-family-name">{f.label}</span>
              <span className="usage-family-count">{countText(f.turns, f.tickets)}</span>
              <span className="usage-family-num">{main(f)}</span>
            </span>
            <span className="usage-family-sub">{usd
              ? f.usd === null ? `${tokenText(f.tokens)} 词元` : `${pctText(f.usd, whole)} · ${tokenText(f.tokens)} 词元`
              : [pctText(f.tokens, whole), f.usd !== null && usdText(f.usd)].filter(Boolean).join(' · ')}</span>
          </li>)}
        </ul>}
      </div>
      <div className="usage-trend">
        <h4 className="usage-title">{per}</h4>
        <UsageChart key={chartKey} buckets={data.buckets} families={families} label={per}
          pick={p => usd ? p.usd : p.tokens} text={usd ? usdText : tokenText} tick={usd ? usdAxis : tokenText} />
      </div>
    </Group>

    <Group title="合计" className="usage-totals">
      <dl className="usage-stats">
        <div><dt>处理的词元</dt><dd>{tokenText(total.tokens)}</dd></div>
        <div><dt>缓存读</dt><dd>{tokenText(split.tokens.cache_read)}</dd></div>
        <div><dt>未缓存输入</dt><dd>{tokenText(split.tokens.input)}</dd></div>
        <div><dt>输出</dt><dd>{tokenText(split.tokens.output)}</dd></div>
        <div><dt>缓存节省</dt><dd>{usdText(split.saved_usd)}</dd></div>
      </dl>
    </Group>

    {parts && SPLIT.some(([k]) => parts[k] > 0) && <Group title={usd ? '费用构成' : '词元构成'} className="usage-split">
      <div className="usage-split-bar" aria-hidden="true">
        {SPLIT.map(([k], i) => parts[k] > 0 && <i key={k} style={{ '--w': parts[k], '--c': `var(--split-${i + 1})` } as CSSProperties} />)}
      </div>
      <ul className="usage-legend">
        {SPLIT.map(([k, name], i) => <li key={k} style={{ '--c': `var(--split-${i + 1})` } as CSSProperties}>
          <i className="usage-swatch" /><span>{name}</span><b>{usd ? usdText(parts[k]) : tokenText(parts[k])}</b>
        </li>)}
      </ul>
    </Group>}

    <Breakdown data={data} amount={amount} />
  </>;
}

/** 明细：按当前的单位排、算占比；行名下面一道细条，长短是跟最多那行比。 */
function Breakdown({ data, amount }: { data: UsageResponse; amount: (x: Amount) => number }) {
  const pages = useMemo(() => data.breakdown.map(b => [b.id, b.label] as const), [data.breakdown]);
  const [want, setWant] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const page = data.breakdown.find(b => b.id === want) ?? data.breakdown[0];
  const switcher = pages.length > 1 && page ? <Segmented options={pages} value={page.id} onChange={setWant} label="明细按什么分" /> : undefined;
  if (!page) return <Group title="明细" className="usage-detail"><p className="set-empty">该时段暂无用量</p></Group>;
  // 「每天」那页照 core 给的日期次序，别的按当前单位从多到少。
  const rows = page.id === 'day' ? page.rows : [...page.rows].sort((a, b) => amount(b) - amount(a));
  const sum = rows.reduce((n, r) => n + amount(r), 0);
  const most = Math.max(...rows.map(amount));
  const shown = open === page.id ? rows : rows.slice(0, FOLD);
  return <Group title="明细" action={switcher} className="usage-detail">
    <table className="usage-table">
      <thead><tr><th>#</th><th>名字</th><th>花费</th><th>占比</th><th>词元</th></tr></thead>
      <tbody>
        {shown.map((r, i) => <tr key={r.key} data-key={r.key} style={{ '--c': toneColor(r.tone), '--w': most > 0 ? amount(r) / most : 0 } as CSSProperties}>
          <td className="usage-rank">{i + 1}</td>
          <td className="usage-name"><span>{r.label}</span><i className="usage-row-bar" aria-hidden="true" /></td>
          <td>{usdText(r.usd)}</td>
          <td>{pctText(amount(r), sum)}</td>
          <td>{tokenText(r.tokens)}</td>
        </tr>)}
      </tbody>
    </table>
    {shown.length < rows.length && <button type="button" className="link-btn usage-more" onClick={() => setOpen(page.id)}>全部 {rows.length} 行</button>}
  </Group>;
}
