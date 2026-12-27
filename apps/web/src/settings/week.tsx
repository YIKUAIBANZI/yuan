// 设置 → 用量底部：一周的指标，周一 0 点到下周一 0 点（本地时间），能往前翻。label、unit 原样用 core 给的。
import { useState } from 'react';
import { Icon } from '../icon.tsx';
import { Group } from './parts.tsx';
import type { SettingsContext } from './sheet.tsx';
import { useSettings } from './use-settings.ts';

type Metrics = { metrics: { key: string; label: string; unit: string; value: number | null }[] };

const DAY = 86_400_000;
const two = (n: number) => String(n).padStart(2, '0');
const md = (d: Date) => `${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const valueText = (v: number) => Number.isInteger(v) ? v.toLocaleString('en-US') : v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** offset 周之前那一周的周一 0 点；0 是这一周。 */
function monday(offset: number): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (d.getDay() + 6) % 7 + offset * 7);
  return d;
}

export function WeekMetrics({ ctx }: { ctx: SettingsContext }) {
  const [offset, setOffset] = useState(0);
  const from = monday(offset);
  const to = monday(offset + 1);
  const { data, failed } = useSettings<Metrics>(ctx.read, `/api/metrics?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`, ctx.stamp);
  const range = `${md(from)} – ${md(new Date(to.getTime() - DAY))}`;
  return <Group title={offset === 0 ? '这一周' : range} label="一周指标" className="week-metrics" action={<span className="week-nav">
    {offset === 0 && <span className="week-range">{range}</span>}
    <button type="button" className="icon-btn week-prev" aria-label="上一周" onClick={() => setOffset(offset - 1)}><Icon name="chevron" /></button>
    {offset < 0 && <button type="button" className="icon-btn" aria-label="下一周" onClick={() => setOffset(offset + 1)}><Icon name="chevron" /></button>}
  </span>}>
    {!data && failed && <p className="set-empty" role="alert">读取失败</p>}
    {data && <table className="week-table">
      <tbody>{data.metrics.map(m => <tr key={m.key} data-metric={m.key}>
        <th scope="row">{m.label}</th>
        <td>{m.value === null ? '—' : <>{valueText(m.value)}<span className="week-unit">{m.unit}</span></>}</td>
      </tr>)}</tbody>
    </table>}
  </Group>;
}
