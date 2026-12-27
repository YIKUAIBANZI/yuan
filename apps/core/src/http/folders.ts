// 聊天里指给元的文件夹。浏览器和 Mac 壳都拿不到拖进来的真实路径，只有名字和里面头几十个条目的名字：
// 和设置「文件夹」页同一套找法，Spotlight 按名字找、留下里面东西对得上的，认不准就弹系统面板让主人点一下。
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { FolderRef, RecentFoldersResponse } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import type { FolderPort } from '../settings/mac-port.ts';

/** 存在的目录给真实路径，否则 null。 */
export function realFolder(path: string): string | null {
  return isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isDirectory() ? realpathSync(path) : null;
}

export function folderRef(path: string, home = process.env.HOME ?? homedir()): FolderRef {
  return { path, label: path === home ? '~' : path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path };
}

const locateBody = z.strictObject({ name: z.string().min(1), children: z.array(z.string()) });

export function mountFolders(app: Hono, deps: { folders: FolderPort; ledger: Ledger }): void {
  // 手机上开直连对话挑文件夹：弹不了 Mac 的面板，给最近在哪些文件夹干过活。
  app.get('/api/folders/recent', (c) => {
    const rows = deps.ledger.db.prepare(`SELECT path FROM (SELECT cwd AS path,created_at AS at FROM conversations WHERE cwd IS NOT NULL
      UNION ALL SELECT json_extract(mandate,'$.repo'),created_at FROM tickets WHERE json_type(mandate,'$.repo')='text') GROUP BY path ORDER BY MAX(at) DESC LIMIT 30`).pluck().all() as string[];
    const folders = [...new Set(rows.flatMap((p) => realFolder(p) ?? []))].slice(0, 12).map((p) => folderRef(p));
    return c.json({ folders } satisfies RecentFoldersResponse);
  });
  // 直接弹系统面板让主人挑一个（开直连对话选工作文件夹）；取消是 204。
  app.post('/api/folders/pick', async (c) => {
    const picked = await deps.folders.pick();
    if (picked === null) return c.body(null, 204);
    const real = realFolder(picked);
    return real ? c.json(folderRef(real)) : c.json({ error: '这不是一个文件夹' }, 400);
  });
  app.post('/api/folders/locate', async (c) => {
    const input = locateBody.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: '参数无效' }, 400);
    const { name, children } = input.data;
    // 不在 Mac 上或 Spotlight 关着时 mdfind 会报错：当没找到，交给面板。
    const found = [...new Set((await deps.folders.find(name).catch(() => []))
      .flatMap((p) => { const real = realFolder(p); return real && children.every((n) => existsSync(join(real, n))) ? [real] : []; }))];
    const [only] = found;
    if (found.length === 1 && only) return c.json(folderRef(only));
    const picked = await deps.folders.pick().catch(() => undefined);
    if (picked === null) return c.body(null, 204);
    const real = picked === undefined ? null : realFolder(picked);
    return real ? c.json(folderRef(real)) : c.json({ error: `没找到「${name}」这个文件夹` }, 400);
  });
}
