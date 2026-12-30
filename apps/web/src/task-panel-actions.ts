import type { PlanView, TaskView } from '@yuan/shared';
import type { IconName } from './icon.tsx';
import type { TakeoverResponse } from '@yuan/shared';
import type { WorkerLabel } from './workers.ts';

/** 子菜单里的一项。face：左边画谁的头像。 */
export type PanelChoice = { id: string; label: string; note?: string; face?: string; checked?: boolean; run: () => unknown };
/** 菜单里的一件事。group 决定摆在哪一段：do 是这件事本身，keep 是整理，end 是收掉。给 more 的点开是子菜单。 */
export type PanelAction = { id: string; label: string; icon: IconName; group: 'do' | 'keep' | 'end'; danger?: boolean; run?: () => unknown; more?: () => PanelChoice[] | Promise<PanelChoice[]> };

export type TaskOps = {
  post: (path: string, body?: unknown) => Promise<unknown>;
  get: <T>(path: string) => Promise<T>;
  label: WorkerLabel;
  /** 打开这件任务，光标放进输入框。 */
  say: (id: string) => void;
  /** 换人后可能是另一张票，跳过去。 */
  open: (id: string) => void;
};
const at = (id: string, verb: string) => `/api/tasks/${encodeURIComponent(id)}/${verb}`;
const has = (task: TaskView, control: NonNullable<TaskView['controls']>[number]) => task.controls?.includes(control) ?? false;

/** 行尾和详情页头那颗钮：在跑的暂停，停着的继续。 */
export function flowAction(task: TaskView, ops: TaskOps): PanelAction | null {
  if (has(task, 'pause')) return { id: 'pause', label: '暂停', icon: 'pause', group: 'do', run: () => ops.post(at(task.id, 'pause')) };
  if (has(task, 'resume')) return { id: 'resume', label: '继续', icon: 'play', group: 'do', run: () => ops.post(at(task.id, 'resume')) };
  return null;
}

/** 换工人的名单：现读，推荐的在最前；没做成的那张还能让原来的工人重做。 */
async function workerChoices(task: TaskView, ops: TaskOps): Promise<PanelChoice[]> {
  const { options } = await ops.get<TakeoverResponse>(at(task.id, 'takeover'));
  return options.map(o => ({
    id: o.worker, label: ops.label(o.worker), face: o.worker, ...(o.same ? { note: '重试' } : o.recommended ? { note: '推荐' } : {}),
    run: async () => { const r = await ops.post(at(task.id, 'takeover'), { worker: o.worker }) as { ticket_id: string }; if (r.ticket_id !== task.id) ops.open(r.ticket_id); },
  }));
}

/** 一件任务此刻能做的事；列表右键、行尾的钮、详情页头的 ⋯ 都从这里取。 */
export function taskActions(task: TaskView, ops: TaskOps, accept?: () => unknown): PanelAction[] {
  const ended = task.ticket_status === 'ended';
  const flow = flowAction(task, ops);
  const redo = ended && has(task, 'switch');
  return [
    ...flow ? [flow] : [],
    ...accept ? [{ id: 'accept', label: '标记为已完成', icon: 'check' as const, group: 'do' as const, run: accept }] : [],
    ...has(task, 'switch') ? [{ id: 'switch', label: redo ? '重新执行' : '更换工人', icon: redo ? 'refresh' as const : 'swap' as const, group: 'do' as const, more: () => workerChoices(task, ops) }] : [],
    ...!task.bot && !redo ? [{ id: 'say', label: ended ? '继续修改…' : '补充说明…', icon: 'pencil' as const, group: 'do' as const, run: () => ops.say(task.id) }] : [],
    ...has(task, 'stop') ? [{ id: 'stop', label: '停止任务', icon: 'stop' as const, group: 'end' as const, danger: true, run: () => ops.post(at(task.id, 'cancel')) }] : [],
  ];
}

/** 行首图标点下去做的事：停着的接着做，停掉和没做成的挑个工人重新执行。 */
export const restartOf = (actions: PanelAction[]) => actions.find(a => a.id === 'resume') ?? actions.find(a => a.id === 'switch') ?? null;

export function planActions(plan: PlanView, ops: Pick<TaskOps, 'post'>, cancel: () => unknown): PanelAction[] {
  return [
    ...plan.status === 'stopped' ? [{ id: 'resume', label: '继续', icon: 'play' as const, group: 'do' as const, run: () => ops.post(`/api/plans/${encodeURIComponent(plan.id)}/resume`) }] : [],
    ...plan.status === 'active' ? [{ id: 'stop', label: '停止清单', icon: 'stop' as const, group: 'end' as const, danger: true, run: cancel }] : [],
  ];
}
