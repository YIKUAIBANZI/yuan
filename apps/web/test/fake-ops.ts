// 任务面板的假动作口：只记发了什么，读「能换的工人」回给定的名单。
import { vi } from 'vitest';
import type { TakeoverResponse } from '@yuan/shared';
import type { TaskOps } from '../src/task-panel-actions.ts';

export function fakeOps({ takeover = { worker: '', options: [] } as TakeoverResponse, ticket = 't' } = {}) {
  const post = vi.fn<TaskOps['post']>(async () => ({ ticket_id: ticket }));
  const read = vi.fn<(path: string) => Promise<TakeoverResponse>>(async () => takeover);
  const say = vi.fn<TaskOps['say']>(); const open = vi.fn<TaskOps['open']>();
  return { post, say, open, read, get: read as unknown as TaskOps['get'], label: (id: string) => id };
}
