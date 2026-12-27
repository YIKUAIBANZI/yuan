import { expect, it } from 'vitest';
import type { TaskView, WorkerEvent } from '@yuan/shared';
import { eventsOfTask, mergeEvents, type EventStore } from '../src/event-state.ts';
const event = (id: number, assignment_id = 'a'): WorkerEvent => ({ id, assignment_id, kind: 'message_chunk', payload: '<script>数据不执行</script>', at: '' });
it('按 id 去重、升序，分 assignment 存储，payload 原样保留', () => {
  const store = mergeEvents({}, [event(3), event(1), event(2, 'b'), event(3)]);
  expect(store).toEqual({ a: [event(1), event(3)], b: [event(2, 'b')] });
  expect(mergeEvents(store, [event(1), event(3)])).toBe(store);
});
it('每 assignment 只留最新 200，已截断旧事件与空输入不改变引用', () => {
  const store = mergeEvents({}, Array.from({ length: 205 }, (_, i) => event(i + 1)));
  expect(store.a).toHaveLength(200); expect(store.a?.[0]?.id).toBe(6); expect(store.a?.at(-1)?.id).toBe(205);
  expect(mergeEvents(store, [event(1)])).toBe(store); expect(mergeEvents(store, [])).toBe(store);
  const empty: EventStore = {}; expect(mergeEvents(empty, [])).toBe(empty);
});

it('eventsOfTask 合并同一任务多个 assignment 的事件，快照里的真实标题优先，不混入别的任务', () => {
  const task = { assignment_ids: ['a1', 'a2'], events: [{ ...event(2, 'a1'), payload: '{"title":"真实"}' }] } as unknown as TaskView;
  const store: EventStore = { a1: [{ ...event(2, 'a1'), payload: '{"title":"占位"}' }, event(5, 'a1')], a2: [event(3, 'a2')], other: [event(4, 'other')] };
  const merged = eventsOfTask(task, store);
  expect(merged.map((e) => e.id)).toEqual([2, 3, 5]);
  expect(merged[0]?.payload).toBe('{"title":"真实"}');
});
