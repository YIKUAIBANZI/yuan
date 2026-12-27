const CAP = 80;

/** 一段话的第一句，去掉 markdown，标题行不算（只有标题时才用它）；一个字都没有（空的、只有表情）是 null。 */
export function firstSentence(text: string): string | null {
  const lines = text.replace(/```[\s\S]*?(```|$)/g, '').split('\n').filter((l) => /[\p{L}\p{N}]/u.test(plain(l)));
  const line = lines.map((l) => /^\s*#{1,6}\s/.test(l) ? undefined : plain(l)).find((l) => l !== undefined) ?? (lines[0] === undefined ? undefined : plain(lines[0]));
  if (line === undefined) return null;
  const sentence = (/^.*?(?:[。！？!?]|\.(?=\s))/u.exec(line)?.[0] ?? line).replace(/[。.]$/, '');
  return clip(sentence, CAP);
}

const plain = (line: string) => line
  .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+(?:\.\s+|、\s*))+/, '')
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/\[\[([^\]]*)\]\]/g, '$1')
  .replace(/\*\*|__|~~|`/g, '')
  .trim();

export const clip = (text: string, n: number): string => { const chars = [...text]; return chars.length > n ? `${chars.slice(0, n - 1).join('')}…` : text; };
/** 头尾都留，中间省掉。 */
export function clipMiddle(text: string, n: number): string {
  const chars = [...text];
  if (chars.length <= n) return text;
  const half = Math.floor(n / 2);
  return `${chars.slice(0, half).join('')}\n…（中间省了 ${chars.length - half * 2} 字）…\n${chars.slice(-half).join('')}`;
}
