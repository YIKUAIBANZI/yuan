// PDF 预览里「眼前是第几页」的算法，不碰 pdf.js，单独能测。

/** 从上往下数，y 落在第几张纸上（从 0 数）：最后一张上沿不低于 y 的。两张之间的缝算上一张的。 */
export function pageAt(count: number, topOf: (index: number) => number, y: number): number {
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (topOf(mid) <= y) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** 拿眼前这一屏的哪条线去问页码。平时是正中；靠近头尾时往两头滑，停在最上面一定是第一页，滚到底一定是最后一页（一屏能放下好几页时也对）。 */
export function readingLine(top: number, view: number, max: number): number {
  if (max <= 0) return 0;
  const edge = Math.min(max, view) / 2;
  const near = Math.min(top, max - top);
  if (near >= edge) return top + view / 2;
  const slide = near / edge * view / 2;
  return top + (top <= max - top ? slide : view - slide);
}

const HAN = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303f\\uff00-\\uffef]';
const HAN_WRAP = new RegExp(`(?<=${HAN})\\s*\\n\\s*(?=${HAN})`, 'gu');
/** PDF 里每一行末尾都是硬换行。中文行接回去不留空格，别的换行由 quote-body.ts 收成一个空格。 */
export const joinLines = (text: string): string => text.replace(HAN_WRAP, '');
