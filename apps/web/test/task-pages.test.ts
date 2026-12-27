import { describe, expect, it } from 'vitest';
import type { TaskView } from '@yuan/shared';
import { addOlder, mergeSnapshot } from '../src/task-state.ts';

const task = (id: string, ended: boolean, rev = 1) => ({ id, rev, ticket_status: ended ? 'ended' : 'running' }) as TaskView;
const ids = (list: TaskView[]) => list.map(t => t.id);

describe('任务分页合并', () => {
  it('翻来的旧票接在后面，同一张取较新的', () => {
    const merged = addOlder([task('a', false), task('b', true, 5)], [task('b', true, 3), task('old', true)]);
    expect(ids(merged)).toEqual(['a', 'b', 'old']);
    expect(merged[1]?.rev).toBe(5);
  });
  it('重新读取第一页不把翻来的旧票顶到最前，刚派的新活仍在最前', () => {
    const current = [task('new', false), task('recent', true), task('old', true)];
    expect(ids(mergeSnapshot(current, [task('recent', true)]))).toEqual(['new', 'recent', 'old']);
  });
});
