import { useCallback, useState } from 'react';
import type { TaskView, WorkerView, WorkersResponse } from '@yuan/shared';
import { getJson } from './get-json.ts';
import type { BoardRead } from './task-thread.tsx';

export type Workers = { list: WorkerView[]; refresh: () => void };
export type WorkerLabel = (id: string) => string;
export const workerIdLabel: WorkerLabel = id => id;
/** 谁在做：接手过的票写成接管链「codex → claude-code」，没换过人就是这一个工人。 */
export const chainLabel = (task: Pick<TaskView, 'worker' | 'chain'>, label: WorkerLabel): string => (task.chain ?? [task.worker]).map(label).join(' → ');

/** 工人表只读：跟着模型页连着的提供方走，改在模型页。 */
export function useWorkers(read: BoardRead): Workers {
  const [data, setData] = useState<WorkersResponse | null>(null);
  const refresh = useCallback(() => {
    void getJson<WorkersResponse>(read, '/api/workers').then(got => { if (got.ok) setData(got.value); });
  }, [read]);
  return { list: data?.workers ?? [], refresh };
}
