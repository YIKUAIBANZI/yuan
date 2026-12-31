import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { LOOK_SHAPES, LOOK_TINTS } from '@yuan/shared';
import type { Look, LookImage, LookShape, LookTint } from '@yuan/shared';
import { Icon } from './icon.tsx';
import { LookView, lookKey, type Mood } from './look.tsx';
import { Segmented } from './segmented.tsx';
import type { BoardRead } from './task-thread.tsx';

const SHAPE_NAMES: Record<LookShape, string> = { knobs: '旋钮', shutter: '快门', antenna: '天线', flap: '信封', screen: '主屏', finder: '取景器', terminal: '终端', pager: '传呼机' };
const TINT_NAMES: Record<LookTint, string> = { lilac: '淡紫', mint: '薄荷', sky: '天蓝', peach: '蜜桃', butter: '奶黄', rose: '玫瑰' };
const TRY: readonly (readonly [Mood, string])[] = [['idle', '待命'], ['working', '工作'], ['waiting', '等待'], ['done', '已完成'], ['stuck', '受阻']];
// 资料页最大画 96px，两倍屏再留点余量。
const SIDE = 512;

/** 主人挑的图裁成居中的方块，缩到 SIDE，转成 PNG 的 base64。 */
async function squarePng(file: File): Promise<string> {
  const picture = await createImageBitmap(file).catch(() => { throw new Error('无法打开这张图片'); });
  const cut = Math.min(picture.width, picture.height);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIDE;
  (canvas.getContext('2d') as CanvasRenderingContext2D).drawImage(picture, (picture.width - cut) / 2, (picture.height - cut) / 2, cut, cut, 0, 0, SIDE, SIDE);
  return canvas.toDataURL('image/png').split(',')[1] as string;
}

/** 换头像：上面是会动的大样，能戳，能试五种状态；下面挑形状、颜色，或者用自己的图。点了就存。 */
export function LookPage({ base, look: saved, read, onPick }: { base: { tint: LookTint }; look: Look; read: BoardRead; onPick: (look: Look) => Promise<unknown> }) {
  const [mood, setMood] = useState<Mood>('idle');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // 刚挑的、还没存完的那个：接着挑颜色要配在它上面，不能配在旧的上。
  const [picked, setPicked] = useState<Look | null>(null);
  const look = picked ?? saved;
  const file = useRef<HTMLInputElement>(null);
  const drawn = 'image' in look ? null : look;
  // 用着自己的图时，形状样张按没挑过时的颜色画。
  const { tint } = drawn ?? base;
  const run = (work: () => Promise<unknown>) => { setError(''); return work().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))); };
  const pick = (next: Look) => {
    if (lookKey(next) === lookKey(look)) return;
    setPicked(next);
    void run(() => onPick(next)).finally(() => setPicked(p => p === next ? null : p));
  };
  const upload = async (chosen: File) => {
    setBusy(true);
    await run(async () => {
      const r = await read('/api/looks', { method: 'POST', body: JSON.stringify({ data: await squarePng(chosen) }) });
      if (!r.ok) throw new Error((await r.json() as { error: string }).error);
      await onPick({ image: (await r.json() as LookImage).image });
    });
    setBusy(false);
  };
  return <div className="look-page">
    <div className="look-stage"><LookView look={look} mood={mood} size="xl" live /></div>
    <Segmented options={TRY} value={mood} onChange={setMood} label="试试各种状态" />
    <div className="look-shapes" role="radiogroup" aria-label="形状">
      {LOOK_SHAPES.map(shape => <button key={shape} type="button" role="radio" className="look-tile" aria-label={SHAPE_NAMES[shape]} title={SHAPE_NAMES[shape]} aria-checked={drawn?.shape === shape}
        onClick={() => pick({ shape, tint })}><LookView look={{ shape, tint }} mood="idle" size="id" live={false} /></button>)}
    </div>
    {drawn && <div className="look-tints" role="radiogroup" aria-label="颜色">
      {LOOK_TINTS.map(t => <button key={t} type="button" role="radio" className="look-tint" data-tint={t} aria-label={TINT_NAMES[t]} title={TINT_NAMES[t]} aria-checked={t === tint}
        onClick={() => pick({ shape: drawn.shape, tint: t })} />)}
    </div>}
    <button type="button" className="btn look-own" disabled={busy} onClick={() => file.current?.click()}><Icon name="image" />{drawn ? '用自己的图' : '换一张图'}</button>
    <input ref={file} type="file" accept="image/*" hidden aria-label="头像图片" onChange={e => { const picked = e.target.files?.[0]; e.target.value = ''; if (picked) void upload(picked); }} />
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}

/** 资料页顶上的大头像：点它去换。 */
export function LookButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return <button type="button" className="look-change" data-page="look" aria-label="换头像" title="换头像" onClick={onClick}>{children}<span className="look-pen"><Icon name="pencil" /></span></button>;
}
