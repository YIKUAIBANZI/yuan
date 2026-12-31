// 开场那块：图标头像、大字、版本和这会儿的实况。窄了收成小版，再窄只剩字。
import { visibleWidth } from '@earendil-works/pi-tui';
import { face, FACE_WIDTH, word, WORD_WIDTH } from './logo.ts';
import { cut, pad } from './text.ts';
import type { Theme } from './theme.ts';

/** brain 是哪家、型号、档位；counts 是几件待处理、几件进行中，没有就是空的；shut 是这会儿闭着眼。 */
export type BannerData = { name: string; version: string; brain: string[]; counts: string[]; shut: boolean };

const GAP = 4;
const FULL = FACE_WIDTH + GAP + WORD_WIDTH + 8;
// 头像右边至少要放得下一行型号。
const SMALL = FACE_WIDTH + 2 + 16;

export function banner(d: BannerData, width: number, theme: Theme): string[] {
  const version = theme.tone('dim', `v${d.version}`);
  const [house = '', ...rest] = d.brain;
  const brain = `${house}${rest.length ? theme.tone('dim', ` · ${rest.join(' · ')}`) : ''}`;
  const counts = d.counts.join(' · ');
  // 没有颜色头像只剩几根线，认不出来，不画。
  const plain = theme.mode === 'none';
  if (width < SMALL || (plain && width < FULL)) return [`${theme.bold(d.name)} ${version}`, brain, ...(counts ? [counts] : [])].map(line => cut(line, width));

  const beside = (right: string[], gap: number, room: number) => {
    if (plain) return right;
    const art = face(theme, d.shut);
    const top = Math.floor((art.length - right.length) / 2);
    return art.map((line, i) => line + ' '.repeat(gap) + cut(right[i - top] ?? '', room));
  };
  if (width < FULL) return beside([`${theme.tone('brand', d.name, { bold: true })} ${version}`, '', house, ...(rest.length ? [theme.tone('dim', rest.join(' · '))] : []), ...(counts ? ['', ...d.counts] : [])], 2, width - FACE_WIDTH - 2);

  const big = word(theme);
  const inner = Math.min(width, 88) - 4;
  const room = inner - FACE_WIDTH - GAP;
  const last = big.length - 1;
  // 版本号跟在大字脚边，放不下就挪到下一行。
  const tail = room >= WORD_WIDTH + 2 + visibleWidth(version);
  const right = [...big.map((line, i) => i === last && tail ? `${line}  ${version}` : line), '', brain, ...(tail ? [] : [version]), ...(counts ? [counts] : [])];
  const line = (text: string) => theme.tone('line', text);
  const edge = '─'.repeat(inner + 2);
  return [line(`╭${edge}╮`), ...beside(right, GAP, room).map(text => `${line('│')} ${pad(text, inner)} ${line('│')}`), line(`╰${edge}╯`)];
}
