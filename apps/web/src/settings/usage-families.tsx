// 用量页每家一行：走势、两条额度、用了多少；指着看它的日历，点开看各型号。有额度的和用得多的单独一行，剩下的并成一行。
import { useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { UsageQuota, UsageResponse } from '@yuan/shared';
import { agoText, amountOf, amountText, RANGE_DAYS, toneColor, untilText, type Unit } from './usage-format.ts';
import { Rows } from './usage-rows.tsx';

/** 走势几天合成一根：天数多了一天一根就成了刺。 */
const BIN = { '7d': 1, '30d': 2, '90d': 6, '1y': 28 } as const;
const LOW = 20;
const REST = 'rest';

type Fam = { id: string; label: string; tone: number; quotas: UsageQuota[]; bins: number[]; used: number };

/** 这一列画哪条：分了组的（Antigravity 两组模型各算各的）取剩得最少的。 */
const quotaIn = (quotas: UsageQuota[], slot: UsageQuota['slot']) => quotas.filter(q => q.slot === slot).sort((a, b) => a.left_pct - b.left_pct)[0];

export function Families({ data, unit, day, open, onOpen, onPeek }: { data: UsageResponse; unit: Unit; day: string | null; open: string | null; onOpen: (id: string | null) => void; onPeek: (id: string | null) => void }) {
  const [rest, setRest] = useState(false);
  const { calendar, range } = data;
  // 谁单独一行、先后怎么排，看整段时间，不看点的那天：换一天，行不会从鼠标底下跳走。
  const { main, others, bins } = useMemo(() => {
    const days = calendar.days, size = BIN[range], from = Math.max(0, days.length - RANGE_DAYS[range]);
    const bins: [number, number][] = [];
    for (let end = days.length; end > from; end -= size) bins.unshift([Math.max(from, end - size), end]);
    const quotas = new Map(data.quotas.map(g => [g.id, g.quotas]));
    const fams = calendar.families.map((f): Fam => {
      const per = bins.map(([a, b]) => f.points.slice(a, b).reduce((n, p) => n + amountOf(p, unit), 0));
      return { id: f.id, label: f.label, tone: f.tone, quotas: quotas.get(f.id) ?? [], bins: per, used: per.reduce((a, b) => a + b, 0) };
    });
    for (const g of data.quotas) if (!fams.some(f => f.id === g.id)) fams.push({ ...g, bins: bins.map(() => 0), used: 0 });
    fams.sort((a, b) => b.used - a.used);
    const whole = fams.reduce((n, f) => n + f.used, 0);
    const alone = (f: Fam) => f.quotas.length > 0 || f.used >= whole / 100 && f.used > 0;
    const small = fams.filter(f => !alone(f) && f.used > 0);
    return { bins, main: fams.filter(f => alone(f) || small.length === 1 && small[0] === f), others: small.length > 1 ? small : [] };
  }, [calendar, data.quotas, range, unit]);

  if (main.length === 0) return <p className="set-empty">该时段暂无用量</p>;
  const most = Math.max(...main.flatMap(f => f.bins));
  const at = day === null ? -1 : calendar.days.indexOf(day);
  const binOn = bins.findIndex(([a, b]) => at >= a && at < b);
  const quota = data.quotas.length > 0;
  const used = (id: string) => data.families.find(f => f.id === id) ?? { tokens: 0, usd: 0 };
  const other = data.families.filter(f => others.some(o => o.id === f.id));

  return <section className="usage-fams" aria-label="各家用量" data-setting="quota" data-quota={quota ? '' : undefined}>
    <div className="usage-fam-row usage-fam-head" aria-hidden="true"><span /><span>走势</span>{quota && <><span>5 小时剩余</span><span>每周剩余</span></>}<span>{unit === 'usd' ? '花费' : '词元'}</span></div>
    {main.map(f => {
      const on = open === f.id, read = f.quotas[0]?.read_at;
      return <div key={f.id} className="usage-fam" data-family={f.id} style={{ '--c': toneColor(f.tone) } as CSSProperties}>
        <div className="usage-fam-row" title={read && `额度：${agoText(read)}`} onPointerEnter={e => { if (e.pointerType === 'mouse') onPeek(f.id); }} onPointerLeave={() => onPeek(null)}>
          <button type="button" className="usage-fam-name" aria-expanded={on} onClick={() => onOpen(on ? null : f.id)}><i className="usage-swatch" /><span>{f.label}</span></button>
          <span className="usage-spark" aria-hidden="true">{f.bins.map((n, i) => <i key={i} data-off={binOn >= 0 && binOn !== i ? '' : undefined} style={{ '--h': most > 0 ? n / most : 0 } as CSSProperties} />)}</span>
          {quota && <><Meter name="5 小时" quota={quotaIn(f.quotas, 'short')} /><Meter name="每周" quota={quotaIn(f.quotas, 'week')} /></>}
          <span className="usage-amount">{amountText(used(f.id), unit)}</span>
        </div>
        {on && <Detail fam={f} data={data} unit={unit} />}
      </div>;
    })}
    {others.length > 0 && <div className="usage-fam" data-family={REST}>
      <div className="usage-fam-row usage-fam-rest">
        <button type="button" className="usage-fam-name" aria-expanded={rest} onClick={() => setRest(!rest)}><i className="usage-swatch" /><span>其余 {others.length} 家</span></button>
        <span className="usage-amount">{amountText({ tokens: other.reduce((n, f) => n + f.tokens, 0), usd: other.some(f => f.usd !== null) || other.length === 0 ? other.reduce((n, f) => n + (f.usd ?? 0), 0) : null }, unit)}</span>
      </div>
      {rest && <div className="usage-fam-more"><Rows rows={other.filter(f => amountOf(f, unit) > 0).map(f => ({ ...f, key: f.id }))} unit={unit} /></div>}
    </div>}
  </section>;
}

function Meter({ name, quota: q }: { name: string; quota: UsageQuota | undefined }) {
  if (!q) return <span className="usage-meter" />;
  const left = Math.round(q.left_pct), until = q.resets_at && untilText(q.resets_at);
  return <span className="usage-meter" role="group" aria-label={`${name} 剩余 ${left}%${until ? `，${until}后重置` : ''}`} data-low={left < LOW ? '' : undefined}>
    <span className="usage-meter-text"><span className="usage-meter-name" aria-hidden="true">{name}</span><b>{left}%</b>{until && <small>{until}后</small>}</span>
    <span className="usage-meter-bar" aria-hidden="true"><i style={{ '--w': q.left_pct / 100 } as CSSProperties} /></span>
  </span>;
}

/** 点开一家：行里那两列没画到的额度，再是各型号。 */
function Detail({ fam, data, unit }: { fam: Fam; data: UsageResponse; unit: Unit }) {
  const models = data.models.filter(m => m.family === fam.id && amountOf(m, unit) > 0);
  const more = fam.quotas.filter(q => q !== quotaIn(fam.quotas, 'short') && q !== quotaIn(fam.quotas, 'week'));
  return <div className="usage-fam-more">
    {more.length > 0 && <ul className="usage-fam-quotas">{more.map(q => <li key={q.window}><Meter name={q.label} quota={q} /></li>)}</ul>}
    {models.length > 0 ? <Rows rows={models} unit={unit} tone={fam.tone} /> : <p className="usage-none">{unit === 'usd' && data.models.some(m => m.family === fam.id) ? '无单价' : '该时段暂无用量'}</p>}
  </div>;
}
