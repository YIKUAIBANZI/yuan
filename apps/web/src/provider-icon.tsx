// 提供方的图标块：登记处给的单色 SVG 用 currentColor 刷（跟着日夜换色），没有或拉不到就写名字头一个字；还在路上时先空着，不闪一下字。
import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';

// 拉到过的地址记一下：行重画、换页回来直接是图。自带的几家是 data:，不用拉。
const loaded = new Set<string>();
const known = (icon?: string): 'ok' | 'wait' | 'none' => !icon ? 'none' : icon.startsWith('data:') || loaded.has(icon) ? 'ok' : 'wait';

export function ProviderIcon({ icon, name }: { icon?: string; name: string }) {
  const [state, setState] = useState(() => known(icon));
  useEffect(() => {
    setState(known(icon));
    if (!icon || known(icon) !== 'wait') return;
    const img = new Image();
    img.onload = () => { loaded.add(icon); setState('ok'); };
    img.onerror = () => setState('none');
    img.src = icon;
    return () => { img.onload = null; img.onerror = null; };
  }, [icon]);
  return state === 'ok'
    ? <span className="prov-icon" aria-hidden="true"><span className="prov-glyph" style={{ '--prov-glyph': `url(${JSON.stringify(icon)})` } as CSSProperties} /></span>
    : <span className="prov-icon" aria-hidden="true">{state === 'none' && Array.from(name)[0]}</span>;
}
