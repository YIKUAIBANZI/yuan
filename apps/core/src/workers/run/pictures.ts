import { copyFileSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { shellPath, slashed } from '../../platform/paths.ts';
import { IMAGE } from '../deliverables.ts';
import type { Artifact } from '../task-dir.ts';

/** 有仓库的票交来的图放这里，一张票一格；忘掉时照这里删。 */
export const picturesDir = (dataDir: string): string => join(dataDir, 'pictures');

/** 有仓库的票没有任务目录：工人标出来的图拷一份进数据目录，worktree 和临时目录清掉以后还在。只收真实位置就在这两处里的，按工人标的先后。 */
export function keepPictures(o: { dataDir: string; ticketId: string; cwd: string; tmp: string; marked: readonly string[] }): Artifact[] {
  const roots = [o.cwd, o.tmp].filter(d => existsSync(d)).map(d => realpathSync(d));
  return o.marked.flatMap((mark) => {
    const given = resolve(o.cwd, shellPath(mark.replace(/^\$(?:TMPDIR\b|\{TMPDIR\})/, () => o.tmp)));
    if (!existsSync(given)) return [];
    const from = realpathSync(given); const root = roots.find(r => from.startsWith(r + sep));
    if (root === undefined || !IMAGE.test(from) || !statSync(from).isFile()) return [];
    const rel = slashed(relative(root, from)); const path = join(picturesDir(o.dataDir), o.ticketId, rel);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    copyFileSync(from, path);
    const { size, mtimeMs } = statSync(path);
    return [{ path, rel, name: basename(path), size, mtimeMs }];
  });
}
