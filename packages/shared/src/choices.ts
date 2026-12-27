// 元问主人挑着答的问题时，单独一行写 1–3 个 [[选项]]（只有一个的多半是「弄好了，接着跑」），后面可能还跟着参考来源；看板画成一排钮，渠道改成几行「· 选项」。
// 账本和元自己的历史留原文，只在显示和发送时摘掉这一行。

const LINE = /^\s*(?:\[\[[^[\]\n]+\]\]\s*){1,3}$/;
const OPTION = /\[\[([^[\]\n]+)\]\]/g;
const FENCE = /^ {0,3}(```|~~~)/;
const MAX_CHARS = 24;

/** 单独一行全是 1–3 个 [[选项]] 就摘掉它，选项另给；有几行只认最后一行。别的样子一概当正文，原样返回。 */
export function choices(text: string): { text: string; options: string[] } {
  const none = { text, options: [] };
  let fence: string | null = null;
  let at = 0;
  let last: { from: number; line: string } | null = null;
  for (const line of text.split('\n')) {
    if (fence !== null) { if (line.trimStart().startsWith(fence)) fence = null; }
    else if (LINE.test(line)) last = { from: at, line };
    else fence = FENCE.exec(line)?.[1] ?? null;
    at += line.length + 1;
  }
  if (!last) return none;
  const options = [...last.line.matchAll(OPTION)].map(m => (m[1] as string).trim());
  if (options.some(o => o === '' || Array.from(o).length > MAX_CHARS)) return none;
  const after = text.slice(last.from + last.line.length).trim();
  return { text: [text.slice(0, last.from).trimEnd(), after].filter(Boolean).join('\n\n'), options };
}

/** 流到一半的回复：选项行不画；末行是「[」或「[[」开头的，多半是选项还没打完，也先不画，免得闪一下又变成钮。 */
export function streamingChoices(text: string): string {
  return choices(text).text.replace(/(^|\n)[ \t]*\[(?:\[[^\n]*)?$/, '').trimEnd();
}
