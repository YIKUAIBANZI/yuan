// 他自己写的规则文件：两份全局的（跟一层 @ 引用），和会话里出现过的工作目录所在仓库根的 CLAUDE.md、AGENTS.md。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { clip, RULES_MAX, type Material } from '../material.ts';

const GLOBAL = (home: string) => [join(home, '.claude', 'CLAUDE.md'), join(home, '.codex', 'AGENTS.md')];
const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

/** 只数全局那几份在不在；仓库里的要先读会话才知道有哪些。 */
export function scan(home: string): { files: number } {
  return { files: GLOBAL(home).filter(isFile).length };
}

// 往上找 .git，到家目录或根为止。
function repoRoot(cwd: string, home: string): string | null {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dir === resolve(home) || dir === dirname(dir)) return null;
  }
}

// 「@路径」单独占一行的是引用：~ 开头的从家目录算，相对的从这份文件所在目录算。
function refs(text: string, file: string, home: string): string[] {
  return [...text.matchAll(/^@(\S+)\s*$/gm)].map((m) => {
    const p = m[1] as string;
    return p.startsWith('~/') ? join(home, p.slice(2)) : isAbsolute(p) ? p : resolve(dirname(file), p);
  });
}

export function read(home: string, cwds: string[]): { files: number; materials: Material[] } {
  const roots = [...new Set(cwds.filter((c) => c && existsSync(c)).map((c) => repoRoot(c, home)).filter((r): r is string => r !== null))];
  const top = [...GLOBAL(home), ...roots.flatMap((r) => [join(r, 'CLAUDE.md'), join(r, 'AGENTS.md')])].filter(isFile);
  const files: string[] = [];
  for (const f of top) {
    files.push(f);
    files.push(...refs(readFileSync(f, 'utf8'), f, home).filter(isFile));
  }
  const paths = new Set<string>(); const bodies = new Set<string>(); const out: Material[] = [];
  for (const f of files) {
    const real = realpathSync(f);
    const text = readFileSync(real, 'utf8').trim();
    const hash = createHash('sha256').update(text).digest('hex');
    if (paths.has(real) || bodies.has(hash) || !text) continue;
    paths.add(real); bodies.add(hash);
    out.push({ id: '', source: 'rules', owner: true, at: statSync(real).mtime.toISOString(), where: f, text: clip(text, RULES_MAX) });
  }
  return { files: out.length, materials: out };
}
