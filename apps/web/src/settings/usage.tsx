// 设置 → 用量：一页到底。上面选单位和时间段，往下是总数和日历、每家一行、构成、用在哪、三条上限，最后进周报。
import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { UsageLimitsRequest, UsageRangeId, UsageResponse } from '@yuan/shared';
import { Icon } from '../icon.tsx';
import { Segmented } from '../segmented.tsx';
import { PageTitle, PushedPage } from './page-parts.tsx';
import { Fold, Why } from './parts.tsx';
import type { SettingsContext, SettingsNav } from './sheet.tsx';
import { Families } from './usage-families.tsx';
import { amountOf, amountText, countText, dayText, tokenText, toneColor, type Unit } from './usage-format.ts';
import { Heat, Hours } from './usage-heat.tsx';
import { Limits } from './usage-limits.tsx';
import { Roles, Split } from './usage-rows.tsx';
import { tryWrite, useFlash, useSettings } from './use-settings.ts';
import { WeekMetrics } from './week.tsx';

export { tokenText } from './usage-format.ts';

const API = '/api/settings/usage';
const UNITS = [['usd', '花费'], ['tokens', '词元']] as const;
export const WEEK_LABEL = '周报';

export function UsageSection({ ctx, nav }: { ctx: SettingsContext; nav: SettingsNav }) {
  const [unit, setUnit] = useState<Unit>('tokens');
  const [range, setRange] = useState<UsageRangeId | null>(null);
  const [day, setDay] = useState<string | null>(null);
  // peek 是鼠标指着的那家，fam 是点开的那家；头上和日历先看指着的。
  const [peek, setPeek] = useState<string | null>(null);
  const [fam, setFam] = useState<string | null>(null);
  const query = new URLSearchParams([...range ? [['range', range]] : [], ...day ? [['day', day]] : []]).toString();
  // 读额度要好几秒，这中间可能换了时间段：读完按那时选的重拉，不用回来的那份。
  const [reads, setReads] = useState(0);
  const { data, failed, reload } = useSettings<UsageResponse>(ctx.read, query ? `${API}?${query}` : API, ctx.stamp + reads);
  const [busy, setBusy] = useState(false);
  const [turning, setTurning] = useState(false);
  const [why, flash] = useFlash();
  const ranges = useMemo(() => data?.ranges.map(r => [r.id, r.label] as const) ?? [], [data?.ranges]);
  const refresh = () => {
    if (busy) return;
    setBusy(true);
    setTurning(true);
    void tryWrite(ctx.read, `${API}/refresh`, 'POST').then(error => { flash(error); setBusy(false); setReads(n => n + 1); });
  };
  // 一打开用量就去读额度，不等点刷新。
  useEffect(refresh, []);
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;

  const limit = (body: UsageLimitsRequest) => void tryWrite(ctx.read, `${API}/limits`, 'PUT', body).then(error => { flash(error); if (!error) void reload(); });
  // 转满一圈才停：请求先回来也不会半圈卡住。
  const settle = () => { if (!busy) setTurning(false); };

  const { total, calendar } = data;
  const hot = [...calendar.families, ...data.quotas].find(f => f.id === (peek ?? fam));
  const shown = hot ? data.families.find(f => f.id === hot.id) ?? { tokens: 0, usd: 0, turns: 0, tickets: 0 } : total;
  const span = data.ranges.find(r => r.id === data.range)?.label ?? '';
  const unpriced = unit === 'usd' && !hot && total.unpriced_tokens > 0 && `${tokenText(total.unpriced_tokens)} 词元无单价`;
  const quiet = calendar.families.length === 0 && data.quotas.length === 0;

  return <div className="usage">
    <div className="usage-top">
      <Segmented options={UNITS} value={unit} onChange={setUnit} label="单位" />
      <Segmented options={ranges} value={range ?? data.range} onChange={next => { setRange(next); setDay(null); }} label="时间范围" />
      <button type="button" className="icon-btn usage-refresh" aria-label="刷新" aria-busy={busy} data-turning={turning ? '' : undefined}
        onClick={refresh} onAnimationIteration={settle} onAnimationEnd={() => setTurning(false)}><Icon name="refresh" /></button>
    </div>

    <section className="usage-head" aria-label="总计" data-year={data.range === '1y' ? '' : undefined} data-one={hot ? '' : undefined} style={{ '--c': toneColor(hot?.tone) } as CSSProperties}>
      <div className="usage-sum">
        <h3 className="usage-title">{[hot?.label, data.day ? dayText(data.day) : `近 ${span}`].filter(Boolean).join(' · ')}</h3>
        <p className="usage-big"><span className="usage-num">{amountText(shown, unit)}</span>{unit === 'usd' && total.estimated && <span className="usage-tag">估算</span>}</p>
        <p className="usage-sub">{countText(shown.turns, shown.tickets)}</p>
        {unpriced && <p className="usage-sub">{unpriced}</p>}
      </div>
      <Heat data={calendar} range={data.range} unit={unit} only={hot?.id} day={day} onDay={setDay} />
      {data.day && <Hours families={hot ? data.families.filter(f => f.id === hot.id) : data.families} unit={unit} />}
    </section>

    {quiet ? <p className="set-empty">暂无用量</p> : <>
      <Families data={data} unit={unit} day={day} open={fam} onOpen={setFam} onPeek={setPeek} />
      <Split split={data.split} unit={unit} />
      <Roles rows={data.roles.filter(r => amountOf(r, unit) > 0)} unit={unit} />
    </>}
    <Limits data={data} onLimit={limit} />
    <div className="set-card"><Fold label={WEEK_LABEL} open={false} onToggle={() => nav.push('week')} /></div>
    <Why text={why} />
  </div>;
}

export const WeekPage = ({ ctx, nav }: { ctx: SettingsContext; nav: SettingsNav }) =>
  <PushedPage from="用量" label={WEEK_LABEL} onBack={nav.back}><PageTitle>{WEEK_LABEL}</PageTitle><WeekMetrics ctx={ctx} /></PushedPage>;
