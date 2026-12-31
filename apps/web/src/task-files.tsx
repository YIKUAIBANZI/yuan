import { useEffect, useRef, useState } from 'react';
import type { AgentFile, FileView } from '@yuan/shared';
import { getJson } from './get-json.ts';
import { Icon } from './icon.tsx';
import { fileUrl } from './file-url.ts';
import { clock, previewKind } from './format.ts';
import { useMachine } from './machine.ts';
import { Markdown } from './markdown.tsx';
import { lastPart } from './paths.ts';
import { PdfThumb } from './pdf-view.tsx';

type Read = (path: string, init?: RequestInit) => Promise<Response>;

export const extOf = (name: string) => name.includes('.') ? name.split('.').pop()?.toLowerCase() ?? '' : '';
// 缩略图里的字只要开头这么多行。
const THUMB_LINES = 10;
// Markdown 的缩略只排开头这么多字，铺满最宽的格子还有富余；整篇排一遍太费。
const THUMB_CHARS = 2000;
const MD_EXT = ['md', 'markdown'];

/** 任务交的东西：关键文档一格一张缩略卡，像一页纸，点开预览；别的文件不逐个列，一个钮在系统的文件管理器里打开工人干活的文件夹。 */
export function TaskFiles({ taskId, docs, folder, count, read, openId, onOpen }: {
  taskId: string; docs: Pick<AgentFile, 'id' | 'name'>[]; folder: string | undefined; count: number | null;
  read: Read; openId: string | null; onOpen: (id: string) => void;
}) {
  const { files } = useMachine();
  const [failed, setFailed] = useState(false);
  if (docs.length === 0 && !folder) return null;
  const openFolder = () => { setFailed(false); void read(`/api/tasks/${encodeURIComponent(taskId)}/folder`, { method: 'POST' }).then(r => { if (!r.ok) setFailed(true); }, () => setFailed(true)); };
  return <div className="task-files">
    {docs.length > 0 && <ul className="doc-cards" aria-label="文档">{docs.map(f => <li key={f.id}>
      <button type="button" className="doc-card" data-row-file={f.id} data-open={openId === f.id || undefined} title={f.name} onClick={() => onOpen(f.id)}>
        <Thumb file={f} read={read} />
        <span className="doc-name">{f.name}</span>
      </button>
    </li>)}</ul>}
    {folder && <button type="button" className="folder-btn" title={`在${files}中打开`} onClick={openFolder}>
      {/* 有仓库的是 worktree，目录名是票号，不给人看。 */}
      <Icon name="folder" /><span className="folder-name">{count === null ? '代码' : lastPart(folder)}</span>
      {count !== null && <span className="folder-count">{count} 个文件</span>}
    </button>}
    {failed && <p className="form-error" role="alert">文件夹已不存在</p>}
  </div>;
}

/** 视频的一帧：开头常是黑场，往里挪一秒。右下角写多长，和图片分得开。 */
function VideoThumb({ url, onFail }: { url: string; onFail: () => void }) {
  const [length, setLength] = useState<number | null>(null);
  return <>
    <video src={url} muted playsInline preload="metadata" tabIndex={-1} onError={onFail}
      onLoadedMetadata={({ currentTarget: v }) => { if (v.videoWidth === 0) { onFail(); return; } v.currentTime = Math.min(1, v.duration / 2); setLength(v.duration); }} />
    {length !== null && Number.isFinite(length) && <span className="out-length">{clock(length)}</span>}
  </>;
}

/** 缩略图：图片就是图；别的滚到眼前才去读，PDF 是第一页，视频是一帧，Markdown 和网页排成一页缩小的纸，别的文本原样几行；其余和读不出来的写个大大的扩展名。 */
export function Thumb({ file, read }: { file: Pick<AgentFile, 'id' | 'name'>; read: Read }) {
  const kind = MD_EXT.includes(extOf(file.name)) ? 'md' : previewKind(file.name);
  const box = useRef<HTMLSpanElement>(null);
  const [lines, setLines] = useState<string | null>(null);
  const [seen, setSeen] = useState(false);
  const [failed, setFailed] = useState(false);
  const url = fileUrl(file.id, '/raw');
  useEffect(() => {
    const el = box.current;
    if (!['text', 'md', 'web', 'pdf', 'video'].includes(kind) || !el) return;
    let live = true;
    const sight = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting)) return;
      sight.disconnect();
      if (kind === 'pdf' || kind === 'video') { setSeen(true); return; }
      // 网页要的是它的地址，不是字：样式和图片得从旁边的文件取。
      if (kind === 'web') { void getJson<FileView>(read, fileUrl(file.id)).then(got => { if (live && got.ok && got.value.exists && got.value.page) setLines(got.value.page); }); return; }
      void read(url).then(async r => {
        if (!r.ok || !live) return;
        const text = await r.text();
        if (live) setLines(kind === 'md' ? text.slice(0, THUMB_CHARS) : text.split('\n').map(l => l.trimEnd()).filter(l => l.trim() !== '').slice(0, THUMB_LINES).join('\n'));
      }).catch(() => undefined);
    });
    sight.observe(el);
    return () => { live = false; sight.disconnect(); };
  }, [file.id, file.name, kind, read]);
  return <span ref={box} className="out-thumb" data-kind={failed ? 'none' : kind} aria-hidden="true">
    {kind === 'image' && <img src={url} alt="" loading="lazy" />}
    {kind === 'text' && lines !== null && <span className="out-lines">{lines}</span>}
    {kind === 'md' && lines !== null && <span className="out-page" inert><Markdown text={lines} copyable={false} /></span>}
    {/* 沙盒全关：缩略里不跑脚本。 */}
    {kind === 'web' && lines !== null && <iframe className="out-web" title={file.name} tabIndex={-1} sandbox="" src={lines} />}
    {kind === 'pdf' && seen && !failed && <PdfThumb url={url} onFail={() => setFailed(true)} />}
    {kind === 'video' && seen && !failed && <VideoThumb url={url} onFail={() => setFailed(true)} />}
    {(kind === 'none' || failed) && <span className="out-ext">{extOf(file.name).toUpperCase() || '文件'}</span>}
  </span>;
}
