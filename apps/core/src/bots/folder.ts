// 专岗的资料文件夹：主人指过的，或默认的 workspace/bots/<名字>。
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { BotFolder } from '@yuan/shared';
import { folderRef } from '../http/folders.ts';
import { dirName } from '../workers/task-dir.ts';
import type { Bot } from './store.ts';

export function botFolder(dataDir: string, bot: Pick<Bot, 'name' | 'folder'>): BotFolder {
  return { ...folderRef(bot.folder ?? join(realpathSync(dataDir), 'workspace', 'bots', dirName(bot.name))), custom: bot.folder !== null };
}
