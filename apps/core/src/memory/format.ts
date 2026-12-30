import { randomBytes } from 'node:crypto';
import type { MemoryStatus } from '@yuan/shared/memory';

export type MemoryItem = {
  lineIndex: number; section: string; status?: MemoryStatus; text: string; id?: string;
  src: string[]; at?: string; by: 'yuan' | 'banz' | 'human'; supersededBy?: string;
};
export type MemoryDocument = {
  frontmatter: string | null; lines: { raw: string; eol: string }[]; items: MemoryItem[];
};

export function isMemoryStatus(status: string): status is MemoryStatus {
  return /^(?:stated|confirmed|proposed|clue|external|superseded→[0-9A-Z]+)$/.test(status);
}

/** 一行到哪为止只有这一份说法：条目的行号、忘掉要删的行都按它数。孤立的回车也算换行。 */
export const splitLines = (text: string): MemoryDocument['lines'] => [...text.matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/g)]
  .filter(match => match[0].length > 0).map(match => ({ raw: match[1] ?? '', eol: match[2] ?? '' }));

// 一行条目怎么写、怎么读只在这里。没有状态、正文却像以状态词开头的，前面垫一个反斜线，读的时候去掉。
const STATE = /^(\\*)\[([^\]]+)\] (.*)$/s;
export function itemLine(status: MemoryStatus | undefined, text: string, comment: string): string {
  const looksLikeState = isMemoryStatus(STATE.exec(text)?.[2] ?? '');
  return `- ${status ? `[${status}] ` : looksLikeState ? '\\' : ''}${text} ${comment}`;
}
export const itemComment = (item: Pick<MemoryItem, 'id' | 'src' | 'at' | 'by'>): string => `<!-- m:${item.id} src:${item.src.join(',')} at:${item.at} by:${item.by} -->`;
/** 给手写的行补编号：原文一个字不动。 */
export const tagLine = (raw: string, item: Pick<MemoryItem, 'id' | 'src' | 'at' | 'by'>): string => `${raw}${/\s$/.test(raw) ? '' : ' '}${itemComment(item)}`;

// 保留每行原文和换行符；只有被操作的行才重新渲染。
export function parseMemory(text: string): MemoryDocument {
  const lines = splitLines(text);
  const items: MemoryItem[] = [];
  let frontmatter: string | null = null; let start = 0;
  if (lines[0]?.raw === '---') {
    const end = lines.findIndex((line, index) => index > 0 && line.raw === '---');
    if (end >= 0) { frontmatter = lines.slice(1, end).map(line => line.raw + line.eol).join(''); start = end + 1; }
  }
  let section = '';
  for (let lineIndex = start; lineIndex < lines.length; lineIndex++) {
    const raw = lines[lineIndex]?.raw ?? '';
    const heading = /^## (.+?)\s*$/.exec(raw);
    if (heading) { section = heading[1] ?? ''; continue; }
    const list = /^- (.*)$/s.exec(raw);
    if (!list) continue;
    let body = list[1] ?? '';
    // 正文和注释之间只有一个空格是写的时候加的，多出来的是正文自己的。
    const comment = / ?<!--\s*m:([^\s]+)([\s\S]*?)-->\s*$/.exec(body);
    const fields = comment?.[2] ?? '';
    if (comment) body = body.slice(0, comment.index);
    const state = STATE.exec(body); const [, slashes = '', word = '', rest = ''] = state ?? [];
    const status = !slashes && isMemoryStatus(word) ? word : undefined;
    if (status) body = rest; else if (isMemoryStatus(word)) body = body.slice(1);
    const by = /(?:^|\s)by:(yuan|banz)(?:\s|$)/.exec(fields)?.[1];
    items.push({ lineIndex, section, status, text: body,
      id: comment?.[1], src: /(?:^|\s)src:([^\s]+)/.exec(fields)?.[1]?.split(',') ?? [],
      at: /(?:^|\s)at:([^\s]+)/.exec(fields)?.[1], by: by === 'yuan' || by === 'banz' ? by : 'human',
      ...(status?.startsWith('superseded→') && { supersededBy: status.slice('superseded→'.length) }) });
  }
  return { frontmatter, lines, items };
}

export function serializeMemory(doc: MemoryDocument): string {
  return doc.lines.map(line => line.raw + line.eol).join('');
}

/** 给模型看的正文：文件头、作废的条目、出处注释是给程序看的，白占预算。主人手写的行原样留。 */
export function promptText(markdown: string): string {
  const { frontmatter, lines, items } = parseMemory(markdown);
  const start = frontmatter === null ? 0 : lines.findIndex((line, index) => index > 0 && line.raw === '---') + 1;
  const byLine = new Map(items.map(item => [item.lineIndex, item]));
  return lines.flatMap(({ raw }, index) => {
    if (index < start || !raw.trim()) return [];
    const item = byLine.get(index);
    if (!item) return [raw];
    if (item.supersededBy) return [];
    return [`- ${item.status && item.status !== 'stated' && item.status !== 'confirmed' ? `[${item.status}] ` : ''}${item.text}`];
  }).join('\n');
}

export function memoryId(now = Date.now()): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let time = BigInt(now); let prefix = '';
  for (let i = 0; i < 10; i++) { prefix = alphabet[Number(time & 31n)] + prefix; time >>= 5n; }
  let random = BigInt(`0x${randomBytes(10).toString('hex')}`); let suffix = '';
  for (let i = 0; i < 16; i++) { suffix = alphabet[Number(random & 31n)] + suffix; random >>= 5n; }
  return prefix + suffix;
}

