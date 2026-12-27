// 提供方的图标块：登记处给的单色 SVG 用 currentColor 刷（跟着日夜换色），没有或拉不到就写名字头一个字。
import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';

// 拉到过的地址记一下：行重画、换页回来不再先闪一下字。
const loaded = new Set<string>();

export function ProviderIcon({ icon, name }: { icon?: string; name: string }) {
  const [ok, setOk] = useState(() => icon !== undefined && loaded.has(icon));
  useEffect(() => {
    if (!icon || loaded.has(icon)) { setOk(icon !== undefined && loaded.has(icon)); return; }
    setOk(false);
    const img = new Image();
    img.onload = () => { loaded.add(icon); setOk(true); };
    img.src = icon;
    return () => { img.onload = null; };
  }, [icon]);
  return ok && icon
    ? <span className="prov-icon" aria-hidden="true"><span className="prov-glyph" style={{ '--prov-glyph': `url(${JSON.stringify(icon)})` } as CSSProperties} /></span>
    : <span className="prov-icon" aria-hidden="true">{Array.from(name)[0]}</span>;
}
