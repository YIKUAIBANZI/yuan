import type { TaskView, WorkerEvent } from '@yuan/shared';

export type EventStore = Record<string, WorkerEvent[]>;

/** payload 作为不透明数据保存，不解析、不执行。 */
export function mergeEvents(store: EventStore, events: WorkerEvent[]): EventStore {
  const incoming = new Map<string, WorkerEvent[]>();
  for (const event of events) {
    const list = incoming.get(event.assignment_id) ?? [];
    list.push(event); incoming.set(event.assignment_id, list);
  }
  let result = store;
  for (const [id, additions] of incoming) {
    const previous = store[id] ?? [];
    const unique = new Map(previous.map((event) => [event.id, event]));
    for (const event of additions) if (!unique.has(event.id)) unique.set(event.id, event);
    const next = [...unique.values()].sort((a, b) => a.id - b.id).slice(-200);
    if (next.length === previous.length && next.every((event, index) => event === previous[index])) continue;
    if (result === store) result = { ...store };
    result[id] = next;
  }
  return result;
}

/** 任务快照里的关键事件（带真实标题）优先，再并上事件流收到的，按 id 去重升序。 */
export function eventsOfTask(task: TaskView, store: EventStore): WorkerEvent[] {
  const merged = new Map<number, WorkerEvent>();
  for (const assignmentId of task.assignment_ids) for (const event of store[assignmentId] ?? []) merged.set(event.id, event);
  for (const event of task.events) merged.set(event.id, event);
  return [...merged.values()].sort((a, b) => a.id - b.id);
}
