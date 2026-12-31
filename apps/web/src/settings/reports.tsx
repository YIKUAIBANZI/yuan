// 设置 → 通用 → 任务汇报：做长活时怎么跟你说。三段示例，点哪段就是哪种。
import type { NotifyResponse, ReportMode, ReportOption } from '@yuan/shared';
import { Icon } from '../icon.tsx';
import { Why } from './parts.tsx';
import type { SettingsContext } from './sheet.tsx';
import { NOTIFY_API, useFlash, useSettings } from './use-settings.ts';

export const REPORTS_LABEL = '任务汇报';

export function Reports({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, set, send, reload } = useSettings<NotifyResponse>(ctx.read, NOTIFY_API, ctx.stamp);
  const [why, flash] = useFlash();
  if (!data && !failed) return null;
  const pick = (mode: ReportMode) => {
    if (!data || mode === data.report.mode) return;
    set({ ...data, report: { ...data.report, mode } });
    // 没存上就换回 core 手上那一种。
    void send(`${NOTIFY_API}/report`, 'PUT', { mode }).then(error => { flash(error); if (error !== null) void reload(); });
  };
  return <section className="set-group" aria-label={REPORTS_LABEL} data-setting="report">
    <div className="set-group-head"><h3 className="set-group-title">{REPORTS_LABEL}</h3></div>
    {data ? <div className="reports" role="radiogroup" aria-label={REPORTS_LABEL}>
      {data.report.options.map(o => <Sample key={o.id} option={o} on={o.id === data.report.mode} onPick={() => pick(o.id)} />)}
    </div> : <p className="set-empty" role="alert">读取失败</p>}
    <Why text={why} />
  </section>;
}

/** 一种汇报方式长什么样：一小段对话，元说的那几句就是这一档会发的。 */
function Sample({ option, on, onPick }: { option: ReportOption; on: boolean; onPick: () => void }) {
  return <button type="button" className="report" role="radio" aria-checked={on} data-mode={option.id} onClick={onPick}>
    <span className="report-talk" aria-hidden="true">
      {option.sample.map(line => <span key={line} className="report-bubble">{line}</span>)}
      {option.sample.length === 0 && <span className="report-quiet" />}
    </span>
    <span className="report-label"><span className="pick-check"><Icon name="check" /></span>{option.label}</span>
  </button>;
}
