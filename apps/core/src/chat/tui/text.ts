// 排一行、排几行：都按终端格子算宽（中文两格），不许超出 width，超了终端会错行。
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { GLYPH } from './theme.ts';

export const cut = (text: string, width: number): string => truncateToWidth(text, width, GLYPH.more);
export const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, ' ');
export const pad = (text: string, width: number): string => text + ' '.repeat(Math.max(0, width - visibleWidth(text)));

/** 头一行带记号，后面的行缩进对齐；记号连空格占 2 格。 */
export function hang(mark: string, text: string, width: number): string[] {
  if (width < 4) return [cut(text, width)];
  return wrapTextWithAnsi(text, width - 2).map((line, i) => `${i === 0 ? mark : ' '} ${line}`);
}
/** 左边让位、右边保住：窄了先截左边。 */
export function spread(left: string, right: string, width: number): string {
  if (right === '') return cut(left, width);
  const room = width - visibleWidth(right) - 2;
  if (room < 8) return cut(right, width);
  return `${pad(cut(left, room), room)}  ${right}`;
}

/** 几样东西用点隔开；放不下就从后面整样地丢，不留半个词。 */
export function fit(words: string[], width: number): string[] {
  const kept = [...words];
  while (kept.length && visibleWidth(kept.join(' · ')) > width) kept.pop();
  return kept;
}

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} 分 ${seconds % 60} 秒` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

/** 几行里只露得出 max 行时，让第 at 行看得见。 */
export function around(lines: string[], at: number, max: number): string[] {
  const from = Math.max(0, Math.min(at - Math.floor(max / 2), lines.length - max));
  return lines.slice(from, from + Math.max(1, max));
}
