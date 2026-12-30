// 设置 → 用量：上面一排切看花费、词元、额度、一周，右边刷新；花费和词元再按来源、时间段筛。
import { useEffect, useMemo, useState } from 'react';
import type { UsageLimitsRequest, UsageRangeId, UsageResponse, UsageSourceId } from '@yuan/shared';
import { Icon } from '../icon.tsx';
import { Segmented } from '../segmented.tsx';
import { Why } from './parts.tsx';
import type { SettingsContext } from './sheet.tsx';
import { Limits } from './usage-limits.tsx';
import { Spend } from './usage-spend.tsx';
import { useFlash, useSettings } from './use-settings.ts';
import { WeekMetrics } from './week.tsx';

export { tokenText } from './usage-format.ts';

const API = '/api/settings/usage';
const VIEWS = [['usd', '花费'], ['tokens', '词元'], ['quota', '额度'], ['week', '周报']] as const;
type View = (typeof VIEWS)[number][0];

export function UsageSection({ ctx, item }: { ctx: SettingsContext; item?: string }) {
  const [view, setView] = useState<View>(item === 'limits' || item === 'quota' ? 'quota' : 'usd');
  const [range, setRange] = useState<UsageRangeId | null>(null);
  const [source, setSource] = useState<UsageSourceId | null>(null);
  const query = new URLSearchParams([...range ? [['range', range]] : [], ...source ? [['source', source]] : []]).toString();
  const path = query ? `${API}?${query}` : API;
  // 读额度要好几秒，这中间可能换了时间段或来源：读完按那时选的重拉，不用回来的那份。
  const [reads, setReads] = useState(0);
  const { data, failed, send, reload } = useSettings<UsageResponse>(ctx.read, path, ctx.stamp + reads);
  const [busy, setBusy] = useState(false);
  const [turning, setTurning] = useState(false);
  const [why, flash] = useFlash();
  const ranges = useMemo(() => data?.ranges.map(r => [r.id, r.label] as const) ?? [], [data?.ranges]);
  const sources = useMemo(() => data?.sources.map(s => [s.id, s.label] as const) ?? [], [data?.sources]);
  const refresh = () => {
    if (busy) return;
    setBusy(true);
    setTurning(true);
    void send(`${API}/refresh`, 'POST').then(error => { flash(error); setBusy(false); setReads(n => n + 1); });
  };
  // 一打开用量就去读额度，不等切到那一页：等切过去时多半已经是新的。
  useEffect(refresh, []);
  if (!data) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;

  // 停在用量里切来切去：每次切到额度也读一次，正在读就不重复。
  const pick = (next: View) => { setView(next); if (next === 'quota' && view !== 'quota') refresh(); };
  // PUT 回的是默认时间段和来源的整页；按眼下选的重拉一次。
  const limit = (body: UsageLimitsRequest) => void send(`${API}/limits`, 'PUT', body).then(error => { flash(error); if (!error) reload(); });
  // 转满一圈才停：请求先回来也不会半圈卡住。
  const settle = () => { if (!busy) setTurning(false); };
  const spend = view === 'usd' || view === 'tokens';

  return <div className="set-groups usage">
    <div className="usage-top">
      <div className="usage-controls">
        <Segmented options={VIEWS} value={view} onChange={pick} label="查看内容" />
        {view !== 'week' && <button type="button" className="icon-btn usage-refresh" aria-label="刷新" aria-busy={busy} data-turning={turning ? '' : undefined}
          onClick={refresh} onAnimationIteration={settle} onAnimationEnd={() => setTurning(false)}><Icon name="refresh" /></button>}
      </div>
      {spend && <div className="usage-controls">
        {sources.length > 0 && <Segmented options={sources} value={source ?? data.source} onChange={setSource} label="使用方" />}
        <Segmented className="usage-range" options={ranges} value={range ?? data.range} onChange={setRange} label="时间范围" />
      </div>}
    </div>
    {spend && <Spend data={data} mode={view} chartKey={`${view}:${data.range}:${data.source}`} />}
    {view === 'quota' && <Limits data={data} onLimit={limit} />}
    {view === 'week' && <WeekMetrics ctx={ctx} />}
    <Why text={why} />
  </div>;
}
