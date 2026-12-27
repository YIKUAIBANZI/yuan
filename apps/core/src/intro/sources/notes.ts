// 别的 AI 替他记的笔记：Claude Code 各项目的 memory/*.md 和 Codex 的 memories/MEMORY.md。不是他亲口说的，owner=false。
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { clip, dirents, RULES_MAX, type Material } from '../material.ts';
import { encode } from './claude.ts';

function files(home: string, dataDir: string): string[] {
  const projects = join(home, '.claude', 'projects'); const own = encode(dataDir);
  const claude = dirents(projects).filter((p) => p.isDirectory() && !p.name.startsWith(own))
    .flatMap((p) => dirents(join(projects, p.name, 'memory')).filter((f) => f.isFile() && f.name.endsWith('.md')).map((f) => join(projects, p.name, 'memory', f.name)));
  const codex = join(home, '.codex', 'memories', 'MEMORY.md');
  return [...claude, ...(existsSync(codex) ? [codex] : [])];
}

export function scan(home: string, dataDir: string): { files: number } {
  return { files: files(home, dataDir).length };
}

export function read(home: string, dataDir: string): { files: number; materials: Material[] } {
  const all = files(home, dataDir);
  const materials = all.flatMap((f): Material[] => {
    const text = readFileSync(f, 'utf8').trim();
    return text ? [{ id: '', source: 'notes', owner: false, at: statSync(f).mtime.toISOString(), where: f, text: clip(text, RULES_MAX) }] : [];
  });
  return { files: all.length, materials };
}
