// 头像：元、bot 和直连的几家共用一套基础头像，形状配颜色；元和 bot 还能换成主人自己的图。
/** 前四种是圆框里探出头的，后四种是悬在圆底上的整机。 */
export const LOOK_SHAPES = ['knobs', 'shutter', 'antenna', 'flap', 'screen', 'finder', 'terminal', 'pager'] as const;
export type LookShape = (typeof LOOK_SHAPES)[number];
export const LOOK_TINTS = ['lilac', 'mint', 'sky', 'peach', 'butter', 'rose'] as const;
export type LookTint = (typeof LOOK_TINTS)[number];
/** image 是 POST /api/looks 给的文件名。 */
export type Look = { shape: LookShape; tint: LookTint } | { image: string };
/** POST /api/looks 交一张 PNG（base64），回它的文件名；图在 GET /api/looks/:image。 */
export type LookImage = { image: string };

export const YUAN_LOOK = { shape: 'knobs', tint: 'lilac' } as const satisfies Look;
type Drawn = { shape: LookShape; tint: LookTint };
// 设计稿上画定的三个。
const DRAWN: readonly (readonly [string, Drawn])[] = [
  ['视频', { shape: 'shutter', tint: 'mint' }], ['codex', { shape: 'antenna', tint: 'sky' }], ['邮件', { shape: 'flap', tint: 'peach' }],
];
const drawnFor = (name: string) => DRAWN.find(([word]) => name.toLowerCase().includes(word))?.[1];
// 发得出去的：双旋钮和淡紫留给元，信封一看就是管邮件的，都不乱发；整机那四种等主人自己挑，左栏默认才是一个画风。
const SPARE: readonly Drawn[] = (['peach', 'butter', 'rose', 'sky', 'mint'] as const).flatMap((tint) => (['shutter', 'antenna'] as const).map((shape) => ({ shape, tint })));

/** 不在 bot 表里的（直连的几家、已经不在岗的）长什么样：同一个名字永远同一个。 */
export function defaultLook(name: string): Drawn {
  const hash = [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  return drawnFor(name) ?? SPARE[hash % SPARE.length] as Drawn;
}

/** 给新到岗的 bot 发一个：画定的没人用就用画定的；不然挑用得最少的，先看整个组合，再看颜色，再看形状。 */
export function spareLook(name: string, used: readonly Look[]): Drawn {
  const drawn = used.flatMap((l) => ('image' in l ? [] : l));
  const count = (l: Partial<Drawn>) => drawn.filter((u) => (l.shape ?? u.shape) === u.shape && (l.tint ?? u.tint) === u.tint).length;
  const own = drawnFor(name);
  if (own && count(own) === 0) return own;
  const cost = ({ shape, tint }: Drawn) => (count({ shape, tint }) * 100 + count({ tint })) * 100 + count({ shape });
  return SPARE.reduce((best, l) => (cost(l) < cost(best) ? l : best));
}
