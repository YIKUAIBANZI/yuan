import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

// 工具、注入和看板共用；词法路径和 realpath 都必须留在同一棵可读树内。
export function memoryPath(dataDir: string, path: string, scopes: readonly string[] = ['memory', 'archive']): string {
  if (!path || isAbsolute(path) || /[\\\r\n\0]/.test(path)) throw new Error('路径越界');
  const parts = path.split('/'); const scope = parts[0] ?? '';
  if (!scopes.includes(scope) || parts.length < 2 || parts.some(p => !p || p.startsWith('.'))) throw new Error('路径越界');
  const data = realpathSync(dataDir); const root = resolve(data, scope);
  if (existsSync(root) && (lstatSync(root).isSymbolicLink() || !statSync(root).isDirectory())) throw new Error('根目录不允许软链');
  const target = resolve(root, ...parts.slice(1));
  let ancestor = target;
  while (!existsSync(ancestor)) {
    try { if (lstatSync(ancestor).isSymbolicLink()) throw new Error('悬空软链'); }
    catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e; }
    ancestor = dirname(ancestor);
  }
  const actual = realpathSync(ancestor);
  const rel = relative(root, actual);
  // 根尚未建立时，只接受数据目录这个已有祖先。
  if (!(actual === data && !existsSync(root)) && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel.split(sep).some(p => p.startsWith('.')))) throw new Error('软链越界');
  return target;
}

export function memoryFile(dataDir: string, file: string): string {
  if (/^(?:archive|eval|config)\//.test(file)) throw new Error('只允许 memory/ 下的路径');
  const path = file.startsWith('memory/') ? file : `memory/${file}`;
  memoryPath(dataDir, path, ['memory']);
  if (!path.endsWith('.md')) throw new Error('记忆必须是 Markdown 文件');
  return path.slice('memory/'.length);
}
