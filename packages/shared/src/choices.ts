// 元问主人拿主意时，把现成答案写成 [[答案]]，看板画成一排钮，渠道改成几行「· 答案」。
// 模型的写法管不住：长短、个数、一行一个还是并排都会变。所以能认的都认；认不成钮的也只露字，不露 [[ ]]。
// 账本和元自己的历史留原文，只在显示和发送时换。

import { bubbles } from './bubbles.ts';

// 答案里可以有成对的单层方括号（a[0]）；后面紧跟「(」的是链接 [[1]](网址)，不算。
const MARK = /\[\[((?:[^[\]\n]|\[[^[\]\n]*\])+)\]\](?!\()/g;
const MARK_OR_CODE = new RegExp(`\`[^\`\\n]*\`|${MARK.source}`, 'g');
// 整行都是答案：去掉答案只剩列表符号、编号、分隔、加粗。
const GLUE = /^\s*(?:(?:\d+|[A-Za-z])[.)、）])?[\s*_+\-•·、，,;；/|｜或]*$/;
// 接在问句后面的一串答案，两个起；只有一个的多半是正文里提到的词。
const TAIL = new RegExp(`(?:${MARK.source}[\\s、，,;；/|｜或]*){2,}$`);
const FENCE = /^ {0,3}(```|~~~)/;

const bare = (line: string) => line.replace(MARK_OR_CODE, (all, option?: string) => option?.trim() ?? all);

/** 最后一组 [[答案]] 摘出来另给（挨着的几行算一组），其余的 [[ ]] 只留里面的字；代码里的不动。 */
export function choices(text: string): { text: string; options: string[] } {
  const out: string[] = [];
  let fence: string | null = null;
  let group: { from: number; to: number; head: string; options: string[] } | null = null;
  let next = false; // 上一行（隔着空行也算）还在这一组里
  for (const line of text.split('\n')) {
    const inside = fence !== null;
    if (fence !== null) { if (line.trimStart().startsWith(fence)) fence = null; }
    else fence = FENCE.exec(line)?.[1] ?? null;
    if (inside || fence !== null) { out.push(line); next = false; continue; }
    const whole = GLUE.test(line.replace(MARK, ''));
    const tail = whole ? line : TAIL.exec(line)?.[0] ?? '';
    const options = [...tail.matchAll(MARK)].map(m => (m[1] as string).trim()).filter(Boolean);
    if (options.length > 0) {
      if (whole && next && group) { group.options.push(...options); group.to = out.length + 1; }
      else group = { from: out.length, to: out.length + 1, head: bare(line.slice(0, line.length - tail.length)), options };
      next = true;
    } else if (line.trim() !== '') next = false;
    out.push(bare(line));
  }
  if (!group) return { text: out.join('\n'), options: [] };
  const before = [...out.slice(0, group.from), group.head].join('\n').trimEnd();
  return { text: [before, out.slice(group.to).join('\n').trim()].filter(Boolean).join('\n\n'), options: group.options };
}

// 末尾没打完的 [[…，连同它前面的列表符号。
const UNFINISHED = /(?:(?<=^|\n)[ \t]*(?:[-*+•]|\d+[.)、])?[ \t*]*)?\[(?:\[(?:(?!\]\])[^\n])*)?$/;

/** 流到一半的回复：没打完的答案先不画，免得闪一下又变成钮。 */
export function streamingChoices(text: string): string {
  return choices(text.replace(UNFINISHED, '')).text.trimEnd();
}

/** 左栏最后一句、搜索结果这类要压成一行的地方：答案只留字，分气泡的 --- 不露。 */
export const plainReply = (text: string): string => bubbles(choices(text).text).map(b => b.text).join('\n');
