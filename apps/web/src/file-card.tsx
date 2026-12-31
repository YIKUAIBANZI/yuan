import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import type { AgentFile, FileView } from '@yuan/shared';
import { Icon } from './icon.tsx';
import { fileIcon, fileSize, previewKind } from './format.ts';
import { fileUrl } from './file-url.ts';
import { useMachine } from './machine.ts';

type Read = (path: string, init?: RequestInit) => Promise<Response>;
export type CardFile = Pick<AgentFile, 'id' | 'name' | 'size'> & { exists?: boolean; error?: boolean };

export const revealFile = async (read: Read, id: string): Promise<boolean> => {
  try { return (await read(fileUrl(id, '/reveal'), { method: 'POST' })).ok; } catch { return false; }
};

/** 一张文件卡。聊天里 320 宽，右栏里撑满（由外层样式定）。exists 为假显示「不在了」。 */
export function FileCard({ file, open, onOpen, onReveal, revealError }: { file: CardFile; open?: boolean; revealError?: boolean; onOpen: () => void; onReveal: () => void }) {
  const show = `在${useMachine().files}中显示`;
  const gone = file.exists === false;
  const unavailable = gone || Boolean(file.error);
  const body = <>
    <span className="file-icon" aria-hidden="true"><Icon name={fileIcon(file.name)} /></span>
    <span className="file-meta">
      <span className="file-name">{file.name}</span>
      <span className="file-size" role={file.error || revealError ? 'alert' : undefined}>{gone ? '已不存在' : file.error ? '读取失败' : revealError ? '无法打开' : fileSize(file.size)}</span>
    </span>
  </>;
  // 文件不在了就只是一行记录，不做成能点的。
  if (unavailable) return <div className="file-card" data-gone><div className="file-main">{body}</div></div>;
  return <div className="file-card" data-open={open || undefined}>
    <button type="button" className="file-main" onClick={onOpen}>{body}</button>
    <button type="button" className="icon-btn file-reveal" title={show} aria-label={show} onClick={onReveal}><Icon name="folder" /></button>
  </div>;
}

// 比这更长的是整页长截图，手机一屏约 2.17；汇报挂的图据此只露最上面一截（.msg-cover）。
const LONG = 2.3;

/**
 * 一串文件：图片直接画出来，别的是文件卡，竖着叠；点哪个都进右栏。
 * 挂载时问一次文件还在不在；图不在了或画不出来，退成文件卡：不在了它说「不在了」，在但坏了照样能点开。
 */
export function FileCards({ files, read, openId, onOpen }: { files: Pick<AgentFile, 'id' | 'name' | 'size' | 'width' | 'height'>[]; read: Read; openId: string | null; onOpen: (id: string) => void }) {
  const [exists, setExists] = useState<Record<string, boolean | 'error'>>({});
  const [revealError, setRevealError] = useState<string | null>(null);
  const [broken, setBroken] = useState<Record<string, true>>({});
  const key = files.map(f => f.id).join();
  useEffect(() => {
    let live = true;
    for (const f of files) {
      void read(fileUrl(f.id)).then(async r => {
        const value = r.ok ? (await r.json() as FileView).exists : 'error';
        if (live) setExists(m => ({ ...m, [f.id]: value }));
      }).catch(() => { if (live) setExists(m => ({ ...m, [f.id]: 'error' })); });
    }
    return () => { live = false; };
  }, [key, read]);
  if (!files.length) return null;
  const images = files.filter(f => previewKind(f.name) === 'image' && exists[f.id] !== false && !broken[f.id]);
  const rest = files.filter(f => !images.includes(f));
  return <div className="file-cards">
    {images.length > 0 && <div className="msg-thumbs" data-many={images.length > 1 || undefined}>
      {images.map(f => <button key={f.id} type="button" className="msg-thumb" aria-label={f.name} title={f.name} data-open={openId === f.id || undefined} data-long={f.width && f.height && f.height > f.width * LONG ? '' : undefined} onClick={() => onOpen(f.id)}>
        {/* 宽高先占好位，图到了不再把下面的话顶下去。 */}
        <img src={fileUrl(f.id, '/raw')} data-sized={f.width && f.height ? '' : undefined} style={{ '--w': f.width, '--h': f.height } as CSSProperties} alt="" loading="lazy" decoding="async" onError={() => setBroken(b => ({ ...b, [f.id]: true }))} />
      </button>)}
    </div>}
    {rest.map(f => <FileCard key={f.id} revealError={revealError === f.id} file={{ ...f, exists: typeof exists[f.id] === 'boolean' ? exists[f.id] as boolean : undefined, error: exists[f.id] === 'error' }} open={openId === f.id} onOpen={() => onOpen(f.id)} onReveal={() => { setRevealError(null); void revealFile(read, f.id).then(ok => { if (!ok) setRevealError(f.id); }); }} />)}
  </div>;
}
