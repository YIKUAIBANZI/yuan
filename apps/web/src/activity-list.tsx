import { ACTIVITY_SOURCES, ACTIVITY_WORDS, REVIEW_MIN } from '@yuan/shared';
import type { ActivityItem, ActivityState } from '@yuan/shared';
import type { Activities } from './activities.ts';
import { Icon, type IconName } from './icon.tsx';
import { clockText, dayText } from './schedule-text.ts';
import { useNow } from './schedules-pane.tsx';
import { OlderMark, ProgressRing } from './tasks-pane.tsx';

// 绿勾只给有东西作证的那种；没东西作证的是灰勾。
const MARKS: Record<Exclude<ActivityState, 'running'>, readonly [IconName, ('ok' | 'bad' | 'wait')?]> = {
  done: ['checksq', 'ok'], replied: ['check'], wait: ['clock', 'wait'], failed: ['cross', 'bad'], stopped: ['stop'], silent: ['bellOff'],
};
function ActivityMark({ state }: { state: ActivityState }) {
  const [icon, mark] = state === 'running' ? [null] : MARKS[state];
  return <span className="row-mark" data-mark={mark} role="img" aria-label={ACTIVITY_WORDS[state]}>{icon ? <Icon name={icon} /> : <ProgressRing ratio={null} />}</span>;
}

/** 第二行：「定时 · 没做成 · 磁盘满了」。做完、做过的只写结果；别的先说状态，免得结果句读着像成了。 */
export function activityLine({ state, source, result }: ActivityItem): string {
  const settled = state === 'done' || state === 'replied';
  return [source !== 'chat' && ACTIVITY_SOURCES[source], (!settled || result === null) && ACTIVITY_WORDS[state], result].filter(Boolean).join(' · ');
}

/** 按天分组，组和行都是新的在上。 */
export function byDay(items: readonly ActivityItem[], now: number, timezone: string): [string, ActivityItem[]][] {
  const days = new Map<string, ActivityItem[]>();
  for (const item of items) {
    const day = dayText(item.at, now, timezone);
    days.set(day, [...days.get(day) ?? [], item]);
  }
  return [...days];
}

/** 做过的事：一件一行，点开看经过。 */
export function ActivityList({ data, timezone, onOpen, onReview }: {
  data: Activities; timezone: string; onOpen: (id: string) => void; onReview: () => void;
}) {
  const now = useNow();
  const { pages } = data;
  if (pages === 'loading') return null;
  if (pages === 'failed') return <p className="ws-empty" role="alert">活动读取失败</p>;
  if (pages.items.length === 0) return <p className="ws-empty" role="status">暂无活动</p>;
  return <div className="runs-list task-groups">
    {pages.marked >= REVIEW_MIN && <button type="button" className="btn btn-soft btn-pill" onClick={onReview}>复盘 · {pages.marked} 件标过的</button>}
    {byDay(pages.items, now, timezone).map(([day, items]) => <section key={day} className="ws-group" aria-label={day}>
      <h3 className="ws-group-title">{day}</h3>
      <ul className="ws-rows">{items.map(item => <li key={item.id}>
        <button type="button" className="ws-row task-row" data-row-run={item.id} data-state={item.state} onClick={() => onOpen(item.id)}>
          <ActivityMark state={item.state} />
          <span className="ws-row-lines"><span className="ws-row-title">{item.title}</span><span className="ws-row-sub">{activityLine(item)}</span></span>
          <span className="task-row-time">
            {(item.rating === 'reject' || item.note !== null) && <span className="run-marked" role="img" aria-label="标过"><Icon name={item.rating === 'reject' ? 'thumbDown' : 'pencil'} /></span>}
            {clockText(item.at, timezone)}
          </span>
        </button>
      </li>)}</ul>
    </section>)}
    {pages.stuck ? <p className="ws-empty" role="alert">更早的活动读取失败 <button type="button" className="link-btn" onClick={data.older}>重试</button></p>
      : pages.next !== null && <OlderMark key={pages.next} onSeen={data.older} />}
  </div>;
}
