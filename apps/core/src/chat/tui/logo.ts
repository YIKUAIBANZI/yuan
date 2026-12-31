// 图标的像素画和大字：一个字符一个像素，照着改就行。画出来一格终端字符放上下两个像素，像素才是方的。
import { ICON, type Theme } from './theme.ts';

/** 产品图标（apps/mac/icon.png）的正脸：带天线的小机器人。点是透明。 */
const FACE = `
....BBBBBBBBBBBBBBBB....
..BBBBBBBBBBBBBBBBBBBB..
.BBBBBBBBB####BBBBBBBBB.
.BBBBBBBB#WWHH#BBBBBBBB.
BBBBBBBBB#HHSS#BBBBBBBBB
BBBBBBBBBB####BBBBBBBBBB
BBBBBBBBBBB##BBBBBBBBBBB
MMBBB##############BBBBB
MMMM#HHHHHHHHHHHHHH#BBBB
MMM#HSS##########SSH#BBB
MMM#S#DDDDDDDDDDDD#S#BBB
MMM#S#WWWWWWWWWWWW#S#BBB
MMM#S#WW##WWWW##WW#S#BBB
MMM#S#WW##WWWW##WW#S#MMM
MMM#S#WW##WWWW##WW#S#MMM
MMM#S#WW##WWWW##WW#S#MMM
bMM#S#WWWWWWWWWWWW#S#MMM
bbb#S#WWWWWWWWWWWW#S#MMM
bbb#SS############SS#MMM
bbbb#SSSSSSSSSSSSSS#MMMM
.bbbb##############MMMM.
.bbbbbbbbbbbbbbbbbMMMMM.
..bbbbbbbbbbbbbbbbbbbb..
....bbbbbbbbbbbbbbbb....
`;
/** 闭眼：从 SHUT_AT 行起换掉这几行，别的像素不动。 */
const SHUT_AT = 12;
const SHUT = `
MMM#S#WWWWWWWWWWWW#S#BBB
MMM#S#WWWWWWWWWWWW#S#MMM
MMM#S#W###WWWW###W#S#MMM
MMM#S#WWWWWWWWWWWW#S#MMM
`;
const FACE_COLORS: Record<string, string> = {
  B: '#B2E2FF', M: '#9AD5FF', b: '#82C0FF', // 底：从左上到右下变深
  '#': ICON.outline, H: '#E4F7FF', S: '#BAE5FF', // 描边和眼睛、外壳的高光、外壳
  W: '#FFFFFF', D: '#DCE3FA', // 屏幕、屏幕上沿的影子
};

const WORD = `
##....##..##....##....####....##....##
##....##..##....##...######...###...##
##....##..##....##..##....##..####..##
.##..##...##....##..##....##..####..##
..####....##....##..##....##..##.##.##
...##.....##....##..########..##.##.##
...##.....##....##..########..##..####
...##.....##....##..##....##..##..####
...##.....########..##....##..##...###
...##......######...##....##..##....##
`;

const grid = (art: string): string[] => art.trim().split('\n');
const mix = (from: string, to: string, at: number): string => {
  const channel = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
  return `#${[1, 3, 5].map(i => Math.round(channel(from, i) + (channel(to, i) - channel(from, i)) * at).toString(16).padStart(2, '0')).join('')}`;
};

/** 上下两行像素并成一行字符；null 是透明，露出终端自己的底色。 */
function halfBlocks(rows: (string | null)[][], theme: Theme): string[] {
  const lines: string[] = [];
  for (let y = 0; y < rows.length; y += 2) {
    const upper = rows[y] ?? []; const lower = rows[y + 1] ?? [];
    lines.push(upper.map((top, x) => {
      const bottom = lower[x] ?? null;
      if (top === null && bottom === null) return ' ';
      if (bottom === null) return theme.paint('▀', { fg: top as string });
      if (top === null) return theme.paint('▄', { fg: bottom });
      return theme.mode === 'none' ? '█' : theme.paint('▀', { fg: top, bg: bottom });
    }).join(''));
  }
  return lines;
}

export const FACE_WIDTH = 24;
export const WORD_WIDTH = 38;
export function face(theme: Theme, shut: boolean): string[] {
  const rows = grid(FACE);
  if (shut) { const eyes = grid(SHUT); rows.splice(SHUT_AT, eyes.length, ...eyes); }
  const pixel = (c: string) => c === '#' && theme.mode === '256color' ? ICON.outline256 : FACE_COLORS[c] ?? null;
  return halfBlocks(rows.map(row => [...row].map(pixel)), theme);
}
export function word(theme: Theme): string[] {
  const rows = grid(WORD);
  // 256 色只有几档蓝，横着也变色会花。
  const slant = theme.mode === 'truecolor' ? 0.25 : 0;
  return halfBlocks(rows.map((row, y) => [...row].map((c, x) => c === '#' ? mix(ICON.wordTop, ICON.wordBottom, (y / rows.length) * (1 - slant) + (x / WORD_WIDTH) * slant) : null)), theme);
}
