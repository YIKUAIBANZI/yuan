import type { FolderRef } from '@yuan/shared';
import type { BoardRead } from './task-thread.tsx';

export const folderName = (f: FolderRef): string => f.label.split('/').filter(Boolean).at(-1) ?? f.label;

/** 系统的文件夹面板由 core 弹（浏览器拿不到真实路径）；主人点了取消是 204，回 null。 */
export async function pickFolder(read: BoardRead): Promise<FolderRef | null> {
  const r = await read('/api/folders/pick', { method: 'POST' });
  if (r.status === 204) return null;
  if (!r.ok) throw new Error((await r.json().catch(() => null) as { error?: string } | null)?.error ?? `选择失败（${r.status}）`);
  return await r.json() as FolderRef;
}
