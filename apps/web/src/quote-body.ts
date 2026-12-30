/** 预览里选出来的一段，和主人对它说的话。 */
export type Quote = { id: string; text: string; note: string };

// 引用太长元也只要认出是哪段，不用整段搬回去。
export const QUOTE_MAX = 300;

/**
 * 对一份文件说的那一条消息的正文。没有引用就是 say 本身；有引用时从新一行起，
 * 每条一行 `> 原文`、下一行评论，条与条空一行，最后空一行接 say。
 */
export function quoteBody(quotes: readonly { text: string; note: string }[], say: string): string {
  if (quotes.length === 0) return say;
  const blocks = quotes.map(q => {
    const flat = Array.from(q.text.replace(/\s+/g, ' ').trim());
    const line = `> ${flat.length > QUOTE_MAX ? `${flat.slice(0, QUOTE_MAX).join('')}…` : flat.join('')}`;
    const note = q.note.trim();
    return note === '' ? line : `${line}\n${note}`;
  });
  const tail = say.trim();
  return `\n${[...blocks, ...(tail === '' ? [] : [tail])].join('\n\n')}`;
}

/** 主人那句里「> 」开头的是引的别人的话：回复它、在别处露一行时只要自己说的。 */
export const ownWords = (text: string) => text.split('\n').filter(l => !l.startsWith('> ')).join('\n').trim() || text.trim();
