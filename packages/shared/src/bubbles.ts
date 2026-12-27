// 元一条回复说了几件事时，在两件事之间单独写一行横线；看板按它断成几个气泡，渠道按它分几条发。
// 横线和围栏的写法与看板的 Markdown 渲染（apps/web/src/markdown.tsx）一致。

export type Bubble = { text: string; at: number };

const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const FENCE = /^ {0,3}(```|~~~)/;

/** text 去掉了首尾空白；at 是 text 在原文里的起点。 */
export function bubbles(text: string): Bubble[] {
  const out: Bubble[] = [];
  const push = (from: number, to: number) => {
    const raw = text.slice(from, to);
    const body = raw.trim();
    if (body !== '') out.push({ text: body, at: from + raw.length - raw.trimStart().length });
  };
  let from = 0;
  let at = 0;
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const end = at + line.length;
    if (fence !== null) {
      if (line.trimStart().startsWith(fence)) fence = null;
    } else {
      const open = FENCE.exec(line);
      if (open) fence = open[1] as string;
      else if (RULE.test(line)) { push(from, at); from = end + 1; }
    }
    at = end + 1;
  }
  push(from, text.length);
  return out;
}
