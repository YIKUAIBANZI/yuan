// 输入框上面的框：要主人处理的卡，和任务列表用的壳。都只管画，选到哪由别处记。
import { visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import type { Card } from '../view.ts';
import { cut, oneLine, pad } from './text.ts';
import { GLYPH, WORDS, type Theme, type Tone } from './theme.ts';

/** 细边框，标题嵌在上沿，hint 嵌在下沿右边。 */
export function box(title: string, body: string[], width: number, tone: Tone, theme: Theme, hint = ''): string[] {
  if (width < 12) return body.map(line => cut(line, width));
  const line = (text: string) => theme.tone(tone, text);
  const head = cut(title, width - 6); const inner = width - 4;
  const foot = hint && visibleWidth(hint) + 8 <= width ? ` ${theme.tone('dim', hint)} ` : '';
  return [`${line('╭─')} ${head} ${line(`${'─'.repeat(width - 5 - visibleWidth(head))}╮`)}`,
    ...body.map(text => `${line('│')} ${pad(cut(text, inner), inner)} ${line('│')}`), `${line(`╰${'─'.repeat(width - 3 - visibleWidth(foot))}`)}${foot}${line('─╯')}`];
}
/** at 是 -1 就一个都没选中。 */
export const choices = (labels: string[], at: number, theme: Theme): string[] =>
  labels.map((label, i) => i === at ? theme.tone('brand', `${GLYPH.prompt} ${oneLine(label)}`, { bold: true }) : `  ${oneLine(label)}`);

export type CardPanel = { card: Card; labels: string[]; at: number; /** 第几张、共几张。 */ order: number; total: number; sending: boolean };
/** 命令和说明一个字不截，长了折行。 */
export function cardPanel(p: CardPanel, width: number, theme: Theme): string[] {
  const inner = Math.max(1, width - 4);
  const detail = p.card.detail.flatMap(text => wrapTextWithAnsi(text, Math.max(1, inner - 2)).map(line => `  ${line}`));
  return box(theme.tone('warm', `${WORDS.inbox}${p.total > 1 ? ` ${p.order}/${p.total}` : ''}`, { bold: true }), [
    ...wrapTextWithAnsi(p.card.title, inner).map(line => theme.bold(line)), ...detail, '',
    ...choices(p.labels, p.at, theme).map((line, i) => p.sending && i === p.at ? `${line} ${theme.tone('dim', GLYPH.more)}` : line),
  ], width, 'warm', theme);
}
/** 收起来的卡：只剩一行。 */
export const foldedCard = (p: Pick<CardPanel, 'card' | 'total'>, width: number, theme: Theme): string =>
  cut(`${theme.tone('warm', `${GLYPH.running} ${WORDS.inbox} ${p.total}`)} ${theme.tone('dim', oneLine(p.card.title))}`, width);
