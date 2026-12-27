// 初识的材料：各路来源读出来的一条条，和几个上限。代码只按形状挑「是不是他说的」，值不值得记交给读材料的工人。
import { createReadStream, existsSync, readdirSync, statSync, type Dirent } from 'node:fs';
import { resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import type { IntroSource } from '@yuan/shared';
import { redact } from '../memory/redact.ts';

export const MSG_MAX = 1200;
export const BEFORE_MAX = 600;
export const RULES_MAX = 8000;
export const WINDOW_DAYS = 90;
export const TOTAL_MAX = 800_000;
export const CHUNK_MAX = 60_000;
export const MAIL_CALLS_MAX = 40;
export const BLOCK_BUDGET = 1000;
export const REFS_MAX = 3;
export const QUOTE_MAX = 200;
export const CAPS = { who: 8, doing: 10, how: 15, people: 8, recents: 8 } as const;

/** before 是 AI 在他这句之前说的最后一段话的结尾；owner 是不是主人说的。id 在落成材料时才编。 */
export type Material = { id: string; source: IntroSource; owner: boolean; at: string; where: string; title?: string; before?: string; text: string };
/** 只数不读：给看板那一行（「485 段对话 · 10 月至今」）。 */
export type Scan = { files: number; sessions: number; from: string | null };

/** 截到 max 字，尾上记还剩多少；进模型前脱敏（他会把 key 贴进对话）。 */
export function clip(text: string, max: number): string {
  const chars = [...redact(text).text];
  return chars.length > max ? `${chars.slice(0, max).join('')}……（另有 ${chars.length - max} 字）` : chars.join('');
}
/** 上文只留结尾：提议和问题多半在结尾。 */
export function tail(text: string, max = BEFORE_MAX): string {
  const chars = [...redact(text).text.trim()];
  return chars.length > max ? `……${chars.slice(-max).join('')}` : chars.join('');
}

export const inside = (path: string, dir: string) => { const p = resolve(path); const d = resolve(dir); return p === d || p.startsWith(d + sep); };

/** 一行一个 JSON；过不了解析的行跳过（文件可能正写到一半）。 */
export async function eachLine(path: string, fn: (row: Record<string, unknown>) => void): Promise<void> {
  const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (row && typeof row === 'object' && !Array.isArray(row)) fn(row as Record<string, unknown>);
  }
}

export const dirents = (dir: string): Dirent[] => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : [];
export const mtime = (path: string) => statSync(path).mtimeMs;
export const str = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined;
export const obj = (v: unknown): Record<string, unknown> | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
