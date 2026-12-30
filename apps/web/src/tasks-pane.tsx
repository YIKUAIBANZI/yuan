import { useEffect, useRef, useState } from 'react';
import { PanelList, PanelRow, rowRef, type PanelRowElement } from './task-panel-list.tsx';
import { TodoGroup, useTodos } from './notebook.tsx';
import { PendingDrop, usePanelFolds, useTaskPanel } from './task-panel.tsx';
import { panelKey, type PanelRef } from '@yuan/shared';
import type { ReactNode } from 'react';
import type { ChannelId, ConversationView, InboxItem, PlanView, SuggestionView, TaskView, WaitView, WorkerEvent } from '@yuan/shared';
import { Avatar } from './avatar.tsx';
import { channelWord } from './channel-text.ts';
import { Icon } from './icon.tsx';
import { planCount } from './plan-page.tsx';
import { StatusMark } from './status-mark.tsx';
import { dayKey } from './schedule-text.ts';
import { useNow } from './schedules-pane.tsx';
import { inboxSentence } from '@yuan/shared';
import { imeKey } from './ime.ts';
import { taskText, waitWord } from './task-thread.tsx';
import { clockTime } from './thread-state.ts';
import { TooLong, overText } from './too-long.tsx';
import { canAcceptPending, awaitingDone, judgingWord, markOf, progressOf, projectTaskLists, statusOf, workLine, type EndedEntry, type Grouped, type Mark, type PlanLiveStep } from './ui-state.ts';
import { refOf, type Waiting, type WaitingEntry } from './waiting.ts';
import { chainLabel, workerIdLabel, type WorkerLabel } from './workers.ts';
import { flowAction, planActions, restartOf, taskActions, type PanelAction, type TaskOps } from './task-panel-actions.ts';
import { TaskPanelMenu, type MenuAnchor } from './task-panel-menu.tsx';

export type TaskTab = 'today' | 'all' | 'cron';

/** 在办多久：从第一次开工算，整分钟。 */
function minutes(task: TaskView, now: number): string | null {
  const from = task.started_at;
  if (!from) return null;
  const min = Math.max(0, Math.floor((now - Date.parse(from)) / 60_000));
  return min < 1 ? '刚开始' : min < 60 ? `${min} 分钟` : `${Math.floor(min / 60)} 小时`;
}

const monthDay = (at: string) => { const d = new Date(at); return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

type Day = 'today' | 'yesterday' | 'earlier';
const DAYS: readonly (readonly [Day, string])[] = [['today', '今天'], ['yesterday', '昨天'], ['earlier', '更早']];

/** 行首的状态图标。 */
function RowMark({ mark, ratio = null }: { mark: Mark; ratio?: number | null }) {
  return <span className="row-mark" data-mark={mark}><StatusMark mark={mark} ratio={ratio} /></span>;
}

/** 一行两层：记号、标题（后面可带新进展的点）、底下一行淡字、右边时间。能标完成时行首是可点的空勾，停着的、没做成的行首点了接着做；这两种和行并排，不套在行里。交给 bot 的活，记号换成它的头像；onClick 为 null 时只是一行字。没办成的（bad）淡字变红，行首不是红叉的再挂一个。
 *  flow：行尾那颗暂停或继续，指上来盖住时间；停着的一直露着。 */
function Row({ mark, ratio = null, bot, title, sub, time, dot, bad, attrs, onClick, onCheck, actions = [], flow = null, removable = false }: {
  mark: Mark; ratio?: number | null; bot?: string | undefined; title: string; sub?: string | null; time?: string | null; dot?: boolean; bad?: boolean;
  attrs: Record<`data-${string}`, string>; onClick: (() => void) | null; onCheck?: (() => unknown) | undefined;
  actions?: PanelAction[]; flow?: PanelAction | null; removable?: boolean;
}) {
  const body = <>
    <span className="ws-row-lines">
      <span className="task-row-line"><span className="ws-row-title">{title}</span>{dot && <span className="ws-row-new" aria-label="有新进展" />}</span>
      {sub && <span className="ws-row-sub" data-tone={bad ? 'bad' : mark === 'stuck' ? 'warn' : undefined}>{bad && mark !== 'bad' && <Icon name="cross" />}{sub}</span>}
    </span>
    {time && <span className="task-row-time">{time}</span>}
  </>;
  const Tag = onClick ? 'button' : 'div';
  const ref = rowRef({ props: { attrs } } as PanelRowElement);
  const restart = !onCheck && !bot && (mark === 'paused' || mark === 'bad') ? restartOf(actions) : null;
  const lead = onCheck || restart ? null : bot ? <span className="row-mark" role="img" aria-label={bot}><Avatar name={bot} size="m" /></span> : <RowMark mark={mark} ratio={ratio} />;
  const line = <Tag {...(onClick && { type: 'button' as const, onClick })} className="ws-row task-row" {...attrs}>{lead}{body}</Tag>;
  const row = onCheck ? <div className="task-pair"><RowCheck accept={onCheck} done={mark === 'review'} />{line}</div>
    : restart || flow ? <div className={flow ? 'task-pair task-flow' : 'task-pair'} data-held={flow && mark === 'paused' ? '' : undefined}>
      {restart && <RowRestart mark={mark} action={restart} twin={restart.id === flow?.id} />}{line}{flow && <FlowButton key={flow.id} action={flow} />}
    </div> : line;
  return ref ? <PanelRow item={ref} actions={actions} removable={removable}>{row}</PanelRow> : <li>{row}</li>;
}

/** 行里点一下就发出去的钮：没收到确认前是忙着的，没成的原因留在行下。 */
function useSend(send: () => unknown) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const run = async () => {
    setBusy(true); setError('');
    try { await send(); } catch (e) { setError(e instanceof Error ? e.message : '没有收到确认，请重试'); } finally { setBusy(false); }
  };
  return { run, state: { disabled: busy, 'aria-busy': busy || undefined }, failed: error && <p className="form-error row-check-error" role="alert">{error}</p> };
}

function FlowButton({ action }: { action: PanelAction }) {
  const { run, state, failed } = useSend(() => action.run?.());
  return <>
    <button type="button" className="flow-btn" data-flow={action.id} aria-label={action.label} title={action.label} {...state} onClick={() => void run()}><Icon name={action.icon} /></button>
    {failed}
  </>;
}

/** 行首的勾：交付了的是空心勾，指上去填实；别的能勾掉的是空框，指上去描出勾。点了就标记完成。没收到确认前不填实，失败把原因留在行下。 */
function RowCheck({ accept, done }: { accept: () => unknown; done: boolean }) {
  const { run, state, failed } = useSend(accept);
  return <>
    <button type="button" className="row-mark row-check" aria-label="标记为已完成" title="标记为已完成" {...state} onClick={() => void run()}>
      <StatusMark mark={done ? 'review' : 'todo'} />
    </button>
    {failed}
  </>;
}

/** 停着的、没做成的行首：指上去换成点完会发生的事。接着做的点了就发；重新执行要挑工人，点了直接列名单。twin：行尾已有同一颗钮，读屏和 Tab 只走那颗。 */
function RowRestart({ mark, action, twin }: { mark: Mark; action: PanelAction; twin: boolean }) {
  const { run, state, failed } = useSend(() => action.run?.());
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const press = (button: HTMLElement) => {
    if (!action.more) { void run(); return; }
    const box = button.getBoundingClientRect();
    setAnchor({ x: box.left, y: box.bottom, trigger: button });
  };
  return <>
    <button type="button" className="row-mark row-check row-restart" data-mark={mark} aria-label={action.label} title={action.label} {...twin && { tabIndex: -1, 'aria-hidden': true }}
      {...action.more && { 'aria-haspopup': 'menu' as const, 'aria-expanded': anchor !== null }} {...state} onClick={e => press(e.currentTarget)}>
      <StatusMark mark={mark} next={action.more ? 'redo' : 'resume'} />
    </button>
    {failed}
    {anchor && <TaskPanelMenu anchor={anchor} actions={[]} pick={action} close={() => setAnchor(null)} />}
  </>;
}

/** 推荐一行：整行是「去做」，行尾的叉是「不要了」，两个按钮并排，叉平时藏着。 */
function SuggestRow({ suggestion, onTake, onDrop }: { suggestion: SuggestionView; onTake: () => void; onDrop: () => void }) {
  return <li className="suggest-item">
    <button type="button" className="ws-row task-row" data-row-suggest={suggestion.id} onClick={onTake}>
      <span className="row-mark" data-mark="suggest"><Icon name="bulb" /></span>
      <span className="ws-row-lines">
        <span className="task-row-line"><span className="ws-row-title">{suggestion.title}</span></span>
        <span className="ws-row-sub" title={suggestion.why}>{suggestion.why}</span>
      </span>
    </button>
    <button type="button" className="icon-btn suggest-drop" data-suggest-drop={suggestion.id} aria-label="忽略" title="忽略" onClick={onDrop}><Icon name="cross" /></button>
  </li>;
}

/** 和任务菜单里「不做了」的撤销同一段时间。 */
const WAIT_UNDO_MS = 8000;
type SettledWait = { id: string; verb: 'later' | 'drop'; at: number };

/** 任务页：等你（回话卡在最上）、进行中（计划挂着当前活步，顶层不重复计数）；「今天」只列今天结束的、收了尾的默认折进「已结束」、最底下是推荐，「全部」按天分三组、能折。 */
export function TasksPane({ tab, grouped, waiting, plans, eventsOf, fresh, incomplete, onTask, onPlan, onItem, onChannel, onSkills, taskConvs, onConv, onConvDone, onAnswer, onWait, onDone, ops, onStopPlan, suggestions, onTake, onDrop, name = '元', workerLabel = workerIdLabel, older = null }: {
  tab: Exclude<TaskTab, 'cron'>; grouped: Grouped; /** 等主人处理的那份清单，和角标、标题是同一份。 */ waiting: Waiting; plans: PlanView[]; eventsOf: (task: TaskView) => WorkerEvent[];
  fresh: (task: TaskView) => boolean; incomplete: boolean;
  /** 还有更早结束的任务没取来时给；滚到底就取下一页。 */
  older?: (() => void) | null;
  /** 元现在叫什么。 */
  name?: string;
  workerLabel?: WorkerLabel;
  onTask: (id: string) => void; onPlan: (id: string) => void; onItem: (id: string) => void; onChannel: (id: ChannelId) => void;
  onSkills: () => void;
  /** 主人添加的任务（带任务标记的旁聊）：在跑的在进行中，别的在等你；点开是那条对话，收下是归档。 */
  taskConvs: ConversationView[]; onConv: (id: string) => void; onConvDone: (id: string) => void;
  /** 等你回话的事：去回话回到当时那句话、框上挂着回它；先放着、不做了交给 core。 */
  onAnswer: (wait: WaitView) => void; onWait: (id: string, act: 'later' | 'drop' | 'restore') => unknown;
  /** 工人做完的票：收下后标成已完成。 */
  onDone: (id: string) => unknown;
  /** 菜单和行尾那颗钮要用的：发命令、读能换的工人、打开任务。 */
  ops: TaskOps;
  onStopPlan: (id: string) => unknown;
  /** 元想的「接下来可以做」，只在今天页最底下。 */
  suggestions: SuggestionView[]; onTake: (suggestion: SuggestionView) => void; onDrop: (id: string) => void;
}) {
  const now = useNow();
  const { folds,toggle } = usePanelFolds();
  const panel = useTaskPanel();
  const todos = useTodos();
  const metadata = new Map(panel?.snapshot?.items.map(i => [panelKey(i),i]));
  const normal = (ref: PanelRef) => { const m = metadata.get(panelKey(ref)); return !m?.pinned && !m?.dismissed_at; };
  const planById = new Map(plans.map(p => [p.id, p]));
  const convsRunning = taskConvs.filter(c => c.status === 'running');
  const waits = waiting.list.flatMap(e => e.kind === 'inbox' && e.item.wait ? [e.item.wait] : []);
  // 刚点了「先放着」「不做了」的：卡收走以后，原来那个位置留一行撤销。
  const [settled, setSettled] = useState<SettledWait[]>([]);
  const [waitError, setWaitError] = useState<{ id: string; text: string } | null>(null);
  const settle = async (wait: WaitView, verb: 'later' | 'drop') => {
    const entry: SettledWait = { id: wait.id, verb, at: waits.indexOf(wait) };
    const gone = () => setSettled(list => list.filter(e => e !== entry));
    setWaitError(null); setSettled(list => [...list.filter(e => e.id !== wait.id), entry]);
    try { await onWait(wait.id, verb); setTimeout(gone, WAIT_UNDO_MS); }
    catch (e) { gone(); setWaitError({ id: wait.id, text: e instanceof Error ? e.message : '没有收到确认，请重试' }); }
  };
  const title = (item: InboxItem) => taskText(item.context?.task_title ?? inboxSentence(item, workerLabel), item.context?.task_title ?? '任务', item.context?.worktree);
  const { runningPlans, standaloneRunning, ended } = projectTaskLists(grouped, plans, eventsOf);
  const running = runningPlans.length + convsRunning.length + standaloneRunning.length;
  const suggest = tab === 'today' ? suggestions : [];

  const togglePlan = (id: string) => toggle(`plans.${id}`,false);

  /** item：这一行点开的不是任务，是它挂着的那件要你处理的事。 */
  const taskRow = (task: TaskView, mark: Mark, sub: string | null, time: string | null, item?: string) => {
    const accept = canAcceptPending(task, grouped.itemsOf(task.id)) || (awaitingDone(task) && statusOf(task, grouped.itemsOf(task.id)).group === 'ended') ? () => onDone(task.id) : undefined;
    return <Row key={task.id} mark={mark} ratio={progressOf(task)} bot={task.bot?.name} title={task.title} sub={sub} time={time} dot={fresh(task)}
      attrs={{ 'data-row-task': task.id, ...task.bot && { 'data-row-bot': task.bot.id }, ...item !== undefined && { 'data-row-inbox': item } }}
      onClick={task.bot?.archived ? null : item === undefined ? () => onTask(task.id) : () => onItem(item)}
      onCheck={accept} actions={taskActions(task, ops, accept)} flow={flowAction(task, ops)} removable={task.ticket_status === 'ended'} />;
  };
  const planRowActions = (plan: PlanView) => planActions(plan, ops, () => onStopPlan(plan.id));

  const runningSub = (task: TaskView) => {
    if (task.bot) return statusOf(task, []).text;
    if (task.pausing || task.waiting_on === 'paused' || task.switching_to) return `${statusOf(task, []).text} · ${chainLabel(task, workerLabel)}`;
    const { text } = workLine(task, eventsOf(task), now);
    return `${chainLabel(task, workerLabel)}${text ? ` · ${text}` : ''}`;
  };

  const planSub = (plan: PlanView, steps: readonly PlanLiveStep[], collapsed: boolean) => {
    const count = planCount(plan);
    const head = `${count.done}/${count.total} 步完成`;
    if (collapsed && steps.length > 0) {
      if (steps.length === 1) {
        const s = steps[0] as (typeof steps)[number];
        return `${head} · ${s.status === 'judging' ? judgingWord(name) : '正在'}：${s.title}`;
      }
      return `${head} · ${steps.length} 步并行中`;
    }
    const workers = [...new Set(plan.steps.flatMap(s => s.bot?.name ?? (s.worker ? workerLabel(s.worker) : [])))].join('、');
    return `${head}${workers ? ` · ${workers}` : ''}`;
  };

  const planRunningRow = (plan: PlanView, steps: readonly PlanLiveStep[]) => {
    const count = planCount(plan);
    const hasSteps = steps.length > 0;
    const collapsed = !!folds[`plans.${plan.id}`];
    return <PanelRow key={plan.id} item={{ kind: 'plan',id: plan.id }} className="plan-group" actions={planRowActions(plan)}>
      <div className="plan-head">
        <button type="button" className="ws-row task-row" data-row-plan={plan.id} onClick={() => onPlan(plan.id)}>
          <RowMark mark="run" ratio={count.total > 0 ? count.done / count.total : 0} />
          <span className="ws-row-lines">
            <span className="task-row-line"><span className="ws-row-title">{plan.title}</span>{collapsed && steps.some(s => s.task && fresh(s.task)) && <span className="ws-row-new" aria-label="有新进展" />}</span>
            <span className="ws-row-sub">{planSub(plan, steps, collapsed)}</span>
          </span>
        </button>
        {hasSteps && <button type="button" className="plan-fold" data-plan-fold={plan.id} aria-expanded={!collapsed}
          aria-label={collapsed ? `展开「${plan.title}」当前步骤` : `收起「${plan.title}」当前步骤`}
          title={collapsed ? '展开当前步骤' : '收起当前步骤'}
          onClick={() => togglePlan(plan.id)}>
          <span className="plan-fold-count">{count.done}/{count.total}</span>
          <Icon name="chevron" />
        </button>}
      </div>
      {hasSteps && !collapsed && <ul className="plan-live-steps" aria-label={`${plan.title}当前步骤`}>
        {steps.map(step => {
          const task = step.task;
          const work = task && step.status === 'running' ? workLine(task, eventsOf(task), now) : null;
          const stuck = work?.stuck ?? false;
          const worker = step.bot ?? (step.worker && workerLabel(step.worker));
          const sub = [worker, step.status === 'judging' ? judgingWord(name) : work?.text].filter(Boolean).join(' · ') || null;
          const time = task && step.status === 'running' ? minutes(task, now) : null;
          const attrs: Record<`data-${string}`, string> = task
            ? { 'data-row-task': task.id, 'data-plan-step': step.key }
            : { 'data-plan-step': step.key };
          return <li key={step.key} className="plan-live-step">
            <button type="button" className="ws-row task-row" {...attrs} onClick={() => task ? onTask(task.id) : onPlan(plan.id)}>
              <RowMark mark={stuck ? 'stuck' : 'run'} ratio={task ? progressOf(task) : null} />
              <span className="ws-row-lines">
                <span className="task-row-line"><span className="ws-row-title">{step.title}</span>{task && fresh(task) && <span className="ws-row-new" aria-label="有新进展" />}</span>
                {sub && <span className="ws-row-sub" data-tone={stuck ? 'warn' : undefined}>{sub}</span>}
              </span>
              {time && <span className="task-row-time">{time}</span>}
            </button>
          </li>;
        })}
      </ul>}
    </PanelRow>;
  };

  const endedRow = (entry: EndedEntry, day: Day) => {
    const time = entry.at === null ? null : day === 'earlier' ? monthDay(entry.at) : clockTime(entry.at);
    if (entry.kind === 'plan') {
      const count = planCount(entry.plan);
      if (entry.terminal !== null) {
        const terminal = entry.terminal;
        return <Row key={entry.plan.id} mark="review" title={entry.plan.title} sub={`已交付 · ${count.done}/${count.total} 步`} time={time} dot={fresh(terminal)}
          attrs={{ 'data-row-plan': entry.plan.id }} onClick={() => onPlan(entry.plan.id)} onCheck={() => onDone(terminal.id)} removable />;
      }
      if (entry.plan.status === 'done') {
        return <Row key={entry.plan.id} mark="ok" title={entry.plan.title} sub={`${count.done}/${count.total} 步完成`} time={time}
          attrs={{ 'data-row-plan': entry.plan.id }} onClick={() => onPlan(entry.plan.id)} removable />;
      }
      const cancelled = entry.plan.stop_reason === 'cancelled';
      return <Row key={entry.plan.id} mark={cancelled ? 'paused' : 'bad'} bad={!cancelled} title={entry.plan.title}
        sub={`${cancelled ? '已取消' : '已停下'} · ${count.done}/${count.total} 步`} time={time}
        attrs={{ 'data-row-plan': entry.plan.id }} onClick={() => onPlan(entry.plan.id)} actions={planRowActions(entry.plan)} removable />;
    }
    const { task } = entry;
    return taskRow(task, markOf(task, []), statusOf(task, []).text, time);
  };

  // 结束的按本地日子分三组，新的在上。
  const timezone=panel?.snapshot?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today=dayKey(now,timezone);const yesterdayDate=new Date(`${today}T00:00:00Z`);yesterdayDate.setUTCDate(yesterdayDate.getUTCDate()-1);
  const yesterday=yesterdayDate.toISOString().slice(0,10);
  const dateOf = new Map(ended.map(e => [e, e.at === null ? null : dayKey(e.at, timezone)]));
  const dayOf = (entry: EndedEntry): Day => { const date = dateOf.get(entry) ?? null; return date === null ? 'earlier' : date >= today ? 'today' : date >= yesterday ? 'yesterday' : 'earlier'; };
  const byDay = (day: Day) => ended.filter(e => dayOf(e) === day);
  const days = (tab === 'today' ? DAYS.slice(0, 1) : DAYS).map(([day, label]) => [day, label, byDay(day)] as const).filter(([, , list]) => list.length > 0);

  const card = (wait: WaitView) => <div key={wait.id} className="task-card" data-wait={wait.id}>
    <p className="task-card-title"><Icon name="bulb" /><span>{wait.title}</span></p>
    <p className="task-card-sub">{wait.missing}{wait.due && ` · ${wait.due.slice(5)} 前`}</p>
    <div className="task-card-acts">
      <button type="button" className="btn btn-primary btn-pill" onClick={() => onAnswer(wait)}>回复</button>
      <button type="button" className="btn btn-soft btn-pill" onClick={() => void settle(wait, 'later')}>稍后处理</button>
      <button type="button" className="btn btn-soft btn-pill" onClick={() => void settle(wait, 'drop')}>取消事项</button>
    </div>
    {waitError?.id === wait.id && <p className="form-error" role="alert">{waitError.text}</p>}
  </div>;

  const undoable = settled.filter(e => !waits.some(w => w.id === e.id));
  const waitCards = waits.map(card);
  for (const e of undoable) waitCards.splice(e.at, 0, <PendingDrop key={`undo-${e.id}`} op={e.id} undo={id => onWait(id, 'restore')} label={e.verb === 'drop' ? '已取消' : '已移至稍后'} />);
  const waitingRow = (entry: WaitingEntry): ReactNode => {
    switch (entry.kind) {
      case 'conversation': { const c = entry.conv; return <Row key={c.id} mark="wait" title={c.title} sub={c.last?.text} bad={c.status === 'failed'} attrs={{ 'data-row-conv': c.id }} onClick={() => onConv(c.id)} onCheck={() => onConvDone(c.id)} removable />; }
      case 'channel': { const c = entry.channel; return <Row key={c.id} mark="wait" title={c.label} sub={channelWord(c.state).status} attrs={{ 'data-row-channel': c.id }} onClick={() => onChannel(c.id)} />; }
      case 'skills': return <Row key="skills" mark="wait" title="技能提议" sub={`${entry.count} 个`} attrs={{ 'data-row-skills': '' }} onClick={onSkills} />;
      // 等回话的画成上面的卡，不再占一行。
      case 'inbox': { const { item } = entry; return item.wait ? null : <Row key={item.id} mark="wait" title={title(item)} sub={waitWord(item) ?? (item.kind === 'alert' ? '提醒' : null)} attrs={{ 'data-inbox-kind': item.kind, 'data-row-inbox': item.id }} onClick={() => onItem(item.id)} />; }
      case 'task': {
        const { task, items } = entry; const plan = task.plan && planById.get(task.plan.id);
        const base = waitWord(items[0]) ?? statusOf(task, items).text;
        const sub = plan && !task.bot ? `${plan.title} · ${base}` : base;
        return taskRow(task, 'wait', sub, null, task.bot && items[0]?.id);
      }
    }
  };
  // 置顶的留在最上面那组，行首照样是等你的图标；它也算在角标的件数里。
  const isPinned = (entry: WaitingEntry) => { const ref = refOf(entry); return ref !== null && !!metadata.get(panelKey(ref))?.pinned; };
  const waitingHere = waiting.list.filter(e => !isPinned(e));
  const runningRows: ReactNode[] = [
    ...runningPlans.map(({ plan,steps }) => planRunningRow(plan,steps)),
    ...convsRunning.map(c => <Row key={c.id} mark="run" title={c.title} sub={c.doing} attrs={{ 'data-row-conv': c.id }} onClick={() => onConv(c.id)} />),
    ...standaloneRunning.map(task => { const paused = task.waiting_on === 'paused'; return taskRow(task, markOf(task,[],workLine(task,[],now).stuck), runningSub(task), paused ? null : minutes(task,now)); }),
  ];
  const restRows = [...runningRows,...ended.map(e => endedRow(e,dayOf(e)))];
  const allRows = [...waiting.hidden.map(waitingRow),...restRows];
  const pinnedRows = [...waiting.list.filter(isPinned).map(waitingRow),...restRows.filter(row => { const ref = rowRef(row as PanelRowElement); return ref && metadata.get(panelKey(ref))?.pinned && !metadata.get(panelKey(ref))?.dismissed_at; })];
  const countNormal = (rows: ReactNode[]) => rows.filter(row => { const ref = rowRef(row as PanelRowElement); return !ref || normal(ref); }).length;
  const waitingCount = waitingHere.length; const runningCount = countNormal(runningRows);
  const listRows = (scope: string,rows: ReactNode[]) => <PanelList key={scope} rows={rows} />;
  const foldGroup = (key: string,label: string,count: number | string,body: ReactNode,defaultOpen = true) => <section className="ws-group" aria-label={label} data-group={key}>
    <h3 className="ws-group-title"><button type="button" className="task-fold" aria-expanded={folds[`groups.${key}`] ?? defaultOpen} onClick={() => toggle(`groups.${key}`,defaultOpen)}>{label}<span className="ws-count">{count}</span><Icon name="chevron" /></button></h3>
    {(folds[`groups.${key}`] ?? defaultOpen) && body}
  </section>;
  const dateScope = (entry: EndedEntry) => dateOf.get(entry) ?? 'unknown';

  // 只有列表底下就是更早的那些时才取：收着的「更早」不该自己把全部历史拉下来。
  // 最底下那组的「已结束」收着也一样，取来的全进了收起的那一叠，记号一直露着。
  const last = days.at(-1);
  const shut = last !== undefined && last[2].some(e => e.settled) && !folds[`settled.${tab}.${last[0]}`];
  const atBottom = !shut && (tab === 'all' ? byDay('earlier').length === 0 || (folds['groups.ended'] ?? false)
    : byDay('earlier').length === 0 && byDay('yesterday').length === 0 && (folds['groups.today'] ?? true));

  return <div className="ws-groups task-groups">
    {incomplete && <p className="card-note" role="status">事件不全，正在重新拉取</p>}
    {pinnedRows.length > 0 && foldGroup('pinned','置顶',pinnedRows.length,<ul className="ws-rows">{pinnedRows}</ul>)}
    {(waitingCount > 0 || undoable.length > 0) && foldGroup('waiting','待处理',waitingCount || '',<>{waitCards}<ul className="ws-rows">{waitingHere.map(waitingRow)}</ul></>)}
    {runningCount > 0 && foldGroup('running','进行中',runningCount,listRows('running',runningRows))}
    {tab === 'today' && <TodoGroup />}
    {days.map(([day,label,entries]) => {
      const list = entries.filter(e => normal({ kind: e.kind,id: e.kind === 'task' ? e.task.id : e.plan.id }));
      if (!list.length) return null;
      const key = `${tab}.${day}`; const settled = list.filter(e => e.settled); const unsettled = list.filter(e => !e.settled);
      const render = (entries: EndedEntry[],state: string) => {
        const scopes = [...new Set(entries.map(dateScope))];
        return scopes.map(date => listRows(`ended:${date}:${state}`,entries.filter(e => dateScope(e) === date).map(e => endedRow(e,day))));
      };
      const body = <>{render(unsettled,'open')}{settled.length > 0 && <>
        <button type="button" className="task-fold task-settled-fold" data-fold="settled" aria-expanded={folds[`settled.${key}`] ?? false} onClick={() => toggle(`settled.${key}`,false)}>已结束<span className="ws-count">{settled.length}</span><Icon name="chevron" /></button>
        {folds[`settled.${key}`] && render(settled,'settled')}
      </>}</>;
      return <div key={key}>{foldGroup(tab === 'all' && day === 'earlier' ? 'ended' : day,label,older && day === 'earlier' ? `${list.length}+` : list.length,body,tab === 'today' || day !== 'earlier')}</div>;
    })}
    {allRows.some(row => { const ref = rowRef(row as PanelRowElement);return ref && metadata.get(panelKey(ref))?.dismissed_at; }) && foldGroup('hidden','已收起',allRows.filter(row => { const ref = rowRef(row as PanelRowElement);return ref && metadata.get(panelKey(ref))?.dismissed_at; }).length,
      <ul className="ws-rows">{allRows.filter(row => { const ref = rowRef(row as PanelRowElement);return ref && metadata.get(panelKey(ref))?.dismissed_at; }).map(row => {
        const ref = rowRef(row as PanelRowElement) as PanelRef;
        const title = (row as React.ReactElement<{ title?: string; children?: ReactNode }>).props.title ?? (ref.kind === 'plan' ? plans.find(p => p.id === ref.id)?.title : ref.id);
        return <li key={panelKey(ref)}><RestorePanelItem item={ref} title={title ?? ref.id} /></li>;
      })}</ul>,false)}
    {suggest.length > 0 && foldGroup('suggest','推荐',suggest.length,<ul className="ws-rows">{suggest.map(s => <SuggestRow key={s.id} suggestion={s} onTake={() => onTake(s)} onDrop={() => onDrop(s.id)} />)}</ul>)}
    {waiting.list.length === 0 && undoable.length === 0 && running === 0 && days.length === 0 && suggest.length === 0 && (tab !== 'today' || todos.length === 0) && <p className="ws-empty" role="status">暂无任务</p>}
    {older && atBottom && <OlderMark key={ended.length} onSeen={older} />}
  </div>;
}

/** 列表底下的记号：露出来就取下一页。每取来一页换一个，还露着就接着取。 */
export function OlderMark({ onSeen }: { onSeen: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const call = useRef(onSeen);
  useEffect(() => { call.current = onSeen; });
  useEffect(() => {
    const mark = ref.current;
    if (!mark) return;
    const watch = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) { watch.disconnect(); call.current(); } });
    watch.observe(mark);
    return () => watch.disconnect();
  }, []);
  return <div ref={ref} data-older="" aria-hidden />;
}

/** 任务页底下的添加框：写一句就是一件任务，回车加上，人留在这页。 */
export function AddTask({ onAdd }: { onAdd: (text: string) => Promise<void> }) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const over = overText(text.trim());
  const submit = () => {
    const task = text.trim();
    if (task === '' || busy || over > 0) return;
    setBusy(true); setError('');
    // 等回音时又写了别的就留着，只清掉刚加进去的那句。
    onAdd(task).then(() => setText(t => t.trim() === task ? '' : t), (e: unknown) => setError(e instanceof Error ? e.message : String(e))).finally(() => setBusy(false));
  };
  return <form className="add-task" onSubmit={event => { event.preventDefault(); submit(); }}>
    <div className="add-task-bar">
      <input className="add-task-input" aria-label="添加任务" placeholder="添加任务…" value={text}
        onChange={event => { setText(event.target.value); setError(''); }}
        onKeyDown={event => { if (event.key === 'Enter' && imeKey(event)) event.preventDefault(); }} />
      {text.trim() !== '' && <button type="submit" className="add-task-go" aria-label="添加" title="添加" disabled={busy || over > 0}><Icon name="send" /></button>}
    </div>
    <TooLong over={over} />
    {error && <p className="form-error" role="alert">{error}</p>}
  </form>;
}

function RestorePanelItem({ item,title }: { item: PanelRef; title: string }) {
  const panel = useTaskPanel(); const [error,setError] = useState('');
  return <div className="panel-pending-drop"><span>{title}</span><button type="button" className="link-btn" onClick={async () => {
    try { await panel?.mutate(`/items/${item.kind}/${encodeURIComponent(item.id)}`,{ dismissed_at: null },'PATCH');setError(''); }
    catch(e) { setError(e instanceof Error ? e.message : '请重试'); }
  }}>恢复显示</button>{error && <span role="alert">{error}</span>}</div>;
}
