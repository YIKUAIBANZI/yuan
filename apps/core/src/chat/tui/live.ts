// 输入框上面那一块活的：清单走到哪、派出去的任务一件一行、元这会儿在做什么。原地刷新，结束了才记进对话。
import { visibleWidth } from '@earendil-works/pi-tui';
import { activityText } from '@yuan/shared';
import type { PlanView, TaskView } from '@yuan/shared';
import { phaseOf, planRows, wordingOf, type PlanRow } from '../view.ts';
import { cut, duration, fit, oneLine, spread } from './text.ts';
import { GLYPH, ICON, WORDS, type Theme, type Tone } from './theme.ts';

const TASKS_SHOWN = 5;
const STEPS_SHOWN = 8;

/** 谁在做：专岗的名字，或者工人的。 */
export const doerOf = (t: TaskView, workerName: (id: string) => string): string => t.bot?.name ?? workerName(t.worker);
/** 做了多久。 */
export const since = (t: TaskView, now: number): string => t.started_at === undefined ? '' : duration(now - Date.parse(t.started_at));

export function taskRow(t: TaskView, now: number, workerName: (id: string) => string, width: number, theme: Theme): string {
  const phase = phaseOf(t);
  const doing = phase === 'running' && t.activity ? activityText(t.activity, now) : { text: phase === 'running' ? null : wordingOf(t), stuck: false };
  const tone: Tone = phase === 'waiting' || doing.stuck ? 'warm' : 'dim';
  const steps = t.progress ? `${t.progress.done}/${t.progress.total}` : '';
  const title = oneLine(t.title);
  // 任务名至少留 12 格，其余给右边。窄了先丢谁在做、再丢多久，到哪一步了留着。
  const room = width - Math.min(visibleWidth(title), 12) - 4;
  const state = doing.text === null ? '' : cut(oneLine(doing.text), Math.max(0, room));
  const kept = fit([state, steps, since(t, now), doerOf(t, workerName)].filter(Boolean), room);
  const facts = kept.filter(word => word !== state).reverse().join(' · ');
  const mark = phase === 'queued' ? theme.tone('dim', GLYPH.pending) : theme.tone(phase === 'waiting' || doing.stuck ? 'warm' : 'brand', GLYPH.running);
  return spread(`${mark} ${title}`, [facts && theme.tone('dim', facts), kept.includes(state) && theme.tone(tone, state)].filter(Boolean).join(theme.tone('dim', ' · ')), width);
}

const OUTCOME: Record<string, [Tone, string]> = { done: ['good', GLYPH.done], end: ['good', GLYPH.done], failed: ['bad', GLYPH.failed], cancelled: ['dim', GLYPH.failed] };
/** 任务结束后记进对话的那一行。 */
export function taskEnd(t: TaskView, now: number, workerName: (id: string) => string, theme: Theme): [mark: string, text: string] {
  const [tone, glyph] = OUTCOME[t.outcome ?? 'end'] as [Tone, string];
  return [theme.tone(tone, glyph), `${oneLine(t.title)}${theme.tone('dim', ` · ${[doerOf(t, workerName), since(t, now), oneLine(wordingOf(t))].filter(Boolean).join(' · ')}`)}`];
}

const STEP: Record<PlanRow['status'], [Tone, string]> = {
  passed: ['good', GLYPH.done], running: ['brand', GLYPH.running], judging: ['brand', GLYPH.running], pending: ['dim', GLYPH.pending], stopped: ['bad', GLYPH.failed], dropped: ['dim', GLYPH.pending],
};
export function planBlock(plan: PlanView, workerName: (id: string) => string, width: number, theme: Theme): string[] {
  const { passed, end, rows } = planRows(plan, workerName);
  // 步骤多了先收起过了的，再截尾。
  const left = rows.length > STEPS_SHOWN ? rows.filter(r => r.status !== 'passed') : rows;
  const shown = left.slice(0, STEPS_SHOWN);
  const row = (r: PlanRow) => {
    const [tone, glyph] = STEP[r.status];
    const title = r.status === 'running' || r.status === 'judging' ? r.title : theme.tone('dim', r.title);
    return spread(`  ${theme.tone(tone, glyph)} ${oneLine(title)}`, cut(theme.tone(r.status === 'stopped' ? 'bad' : 'dim', oneLine([r.who, r.why].filter(Boolean).join(' · '))), Math.max(0, width - 18)), width);
  };
  return [cut(`${theme.bold(oneLine(plan.title))} ${theme.tone('dim', `${WORDS.plan} ${passed}/${rows.length}${end}`)}`, width), ...shown.map(row),
    ...(left.length > shown.length ? [cut(theme.tone('dim', `  ${GLYPH.more} 还有 ${left.length - shown.length} 步`), width)] : [])];
}

export function taskBlock(tasks: TaskView[], now: number, workerName: (id: string) => string, width: number, theme: Theme): string[] {
  const shown = tasks.slice(0, TASKS_SHOWN);
  return [...shown.map(t => taskRow(t, now, workerName, width, theme)), ...(tasks.length > shown.length ? [cut(theme.tone('dim', `${GLYPH.more} 还有 ${tasks.length - shown.length} 件`), width)] : [])];
}

// 图标里那张脸，干活时左右看看、眨一下眼。一帧 250 毫秒。
const EYES = [...Array<string>(6).fill(' ▮ ▮ '), ' ▬ ▬ ', ...Array<string>(3).fill(' ▮ ▮ '), ...Array<string>(4).fill('▮ ▮  '), ...Array<string>(4).fill('  ▮ ▮'), ...Array<string>(3).fill(' ▮ ▮ '), ' ▬ ▬ '];
export function working(word: string, ms: number, frame: number, width: number, theme: Theme): string {
  const eyes = theme.paint(EYES[frame % EYES.length] as string, { fg: ICON.outline, bg: ICON.face, bold: true });
  const left = `${eyes} ${oneLine(word)}${theme.tone('dim', ` · ${duration(ms)}`)}`;
  const stop = theme.tone('dim', WORDS.escStop);
  return visibleWidth(left) + visibleWidth(stop) + 3 <= width ? `${left}   ${stop}` : cut(left, width);
}
