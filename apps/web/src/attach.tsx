import { useEffect, useId, useRef, useState } from 'react';
import type { ClipboardEvent, CSSProperties, DragEvent } from 'react';
import { MAX_ATTACH_BYTES, MAX_ATTACH_FILES, MAX_ATTACH_TOTAL_BYTES } from '@yuan/shared';
import type { FolderRef, OutgoingFile } from '@yuan/shared';
import { fileIcon, fileSize, previewKind } from './format.ts';
import { Icon } from './icon.tsx';
import { useImageZoom } from './image-zoom.ts';
import { Sheet, SheetHead } from './sheet.tsx';

/** 输入框里的「+」：点了开系统的选文件窗。 */
export function AttachButton({ onFiles }: { onFiles: (files: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <button type="button" className="icon-btn composer-tool" aria-label="添加文件" title="添加文件" onClick={() => input.current?.click()}><Icon name="plus" /></button>
    {/* 选完清空，同一个文件才能接着再选一次。 */}
    <input ref={input} type="file" multiple hidden onChange={(event) => { onFiles([...(event.target.files ?? [])]); event.target.value = ''; }} />
  </>;
}

export const isImage = (name: string) => previewKind(name) === 'image';

/** 还在本机、没发出去的图。地址跟着这个文件建、跟着它收，换了文件不留旧的。 */
export function LocalImage({ file, className }: { file: File; className?: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => { const made = URL.createObjectURL(file); setUrl(made); return () => { URL.revokeObjectURL(made); }; }, [file]);
  return <img className={className} src={url} alt={file.name} />;
}

/** 点开看的那张，和它原图的像素：缩略图里已经读出来了，卡一开就是对的大小。 */
type Viewed = { file: File; width: number; height: number };

function ImageView({ file, width, height }: Viewed) {
  const box = useRef<HTMLDivElement>(null);
  useImageZoom(box, true);
  return <div ref={box} className="image-view" style={{ '--w': width, '--h': height } as CSSProperties}><LocalImage file={file} className="preview-image" /></div>;
}

/** 挂在输入框里的文件夹：path 还没回来时 core 正在认是本机哪一个。 */
export type HeldFolder = { key: string; name: string; ref?: FolderRef };

/** 挂在输入框里、还没发出去的文件：图片是缩略图，点开看大图；别的是一块带名字和大小的小卡；文件夹那块写路径。 */
export function FileChips({ files, folders, onRemove, onRemoveFolder }: { files: File[]; folders: HeldFolder[]; onRemove: (index: number) => void; onRemoveFolder: (key: string) => void }) {
  const id = useId();
  // 关的时候卡还要淡出一会儿，图得留着，所以开没开另记。
  const [viewed, setViewed] = useState<Viewed | null>(null);
  const [open, setOpen] = useState(false);
  if (files.length === 0 && folders.length === 0) return null;
  const view = (file: File, img: HTMLImageElement) => { setViewed({ file, width: img.naturalWidth, height: img.naturalHeight }); setOpen(true); };
  return <><ul className="composer-files" aria-label="要发的文件">
    {folders.map(folder => <li key={folder.key} className="composer-file" data-kind="folder" title={folder.ref?.path ?? folder.name}>
      <span className="file-icon" aria-hidden="true"><Icon name="folder" /></span>
      <span className="composer-file-meta">
        <span className="composer-file-name">{folder.name}</span>
        <span className="composer-file-size">{folder.ref?.label ?? '查找中'}</span>
      </span>
      <button className="composer-file-x" type="button" aria-label={`移除${folder.name}`} onClick={() => onRemoveFolder(folder.key)}><Icon name="close" /></button>
    </li>)}
    {files.map((file, index) => <li key={`${index}:${file.name}`} className="composer-file" data-kind={isImage(file.name) ? 'image' : 'file'} title={file.name}>
      {isImage(file.name) ? <button type="button" className="composer-file-open" aria-label={`预览${file.name}`}
        onClick={event => { const img = event.currentTarget.querySelector('img'); if (img) view(file, img); }}><LocalImage file={file} /></button> : <>
        <span className="file-icon" aria-hidden="true"><Icon name={fileIcon(file.name)} /></span>
        <span className="composer-file-meta">
          <span className="composer-file-name">{file.name}</span>
          <span className="composer-file-size">{fileSize(file.size)}</span>
        </span>
      </>}
      <button className="composer-file-x" type="button" aria-label={`移除${file.name}`} onClick={() => onRemove(index)}><Icon name="close" /></button>
    </li>)}
  </ul>
  {viewed && <Sheet id={id} label={viewed.file.name} open={open} onClose={() => setOpen(false)} className="image-sheet" focusContainer>
    <SheetHead title={viewed.file.name} onClose={() => setOpen(false)} />
    <ImageView {...viewed} />
  </Sheet>}</>;
}

const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files');

/** 拖进来的一个文件夹：网页拿不到它的路径，只有名字和头几十个条目的名字，core 靠这些认出是本机哪一个。 */
export type DroppedFolder = { name: string; children: string[] };
const CHILDREN = 40;

function readFolder(entry: FileSystemDirectoryEntry): Promise<DroppedFolder> {
  return new Promise(resolve => entry.createReader().readEntries(
    list => resolve({ name: entry.name, children: list.slice(0, CHILDREN).map(e => e.name) }),
    () => resolve({ name: entry.name, children: [] })));
}

/** 拖进来的东西分成文件和文件夹。文件夹在 files 里也有一份（0 字节、读不了），只能靠 entry 认；entry 过了 drop 那一拍就取不到。 */
export function droppedItems(data: DataTransfer): { files: File[]; folders: Promise<DroppedFolder[]> } {
  const files: File[] = []; const folders: Promise<DroppedFolder>[] = [];
  for (const item of [...data.items]) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry();
    if (entry?.isDirectory) folders.push(readFolder(entry as FileSystemDirectoryEntry));
    else { const file = item.getAsFile(); if (file) files.push(file); }
  }
  return { files, folders: Promise.all(folders) };
}

/** 文件拖进窗口任何地方都算给对话的：不接住的话，浏览器会把整页换成那个文件。 */
export function useFileDrop(onFiles: (files: File[]) => void, onFolders: (folders: DroppedFolder[]) => void, own = false) {
  // 进出子元素各报一次，数层数才知道是不是真的拖出去了。
  const depth = useRef(0);
  const [over, setOver] = useState(false);
  // own：这一块自己收，不让外面整窗的那份也接一遍。
  const mine = (event: DragEvent) => { const yes = carriesFiles(event); if (yes && own) event.stopPropagation(); return yes; };
  return {
    over,
    handlers: {
      onDragEnter: (event: DragEvent) => { if (!mine(event)) return; depth.current += 1; setOver(true); },
      onDragOver: (event: DragEvent) => { if (mine(event)) event.preventDefault(); },
      onDragLeave: (event: DragEvent) => { if (!mine(event)) return; depth.current -= 1; if (depth.current === 0) setOver(false); },
      onDrop: (event: DragEvent) => {
        if (!mine(event)) return;
        event.preventDefault(); depth.current = 0; setOver(false);
        const { files, folders } = droppedItems(event.dataTransfer);
        if (files.length > 0) onFiles(files);
        void folders.then(found => { if (found.length > 0) onFolders(found); });
      },
    },
  };
}

/** 能挂的文件和挂不上的那句话。空文件发过去是张「0 B」的卡；读不了的（文件夹、没权限）发的时候才炸，都在挂之前拦下。 */
export async function readable(files: File[]): Promise<{ ok: File[]; why: string | null }> {
  const read = await Promise.all(files.map(file => file.size > 0 && file.slice(0, 1).arrayBuffer().then(() => true, () => false)));
  const empty = files.filter(file => file.size === 0).map(file => `「${file.name}」`);
  const broken = files.filter((file, i) => file.size > 0 && !read[i]).map(file => `「${file.name}」`);
  const why = [empty.length > 0 && `${empty.join('')}是空文件`, broken.length > 0 && `${broken.join('')}无法读取`].filter(Boolean).join('，');
  return { ok: files.filter((_, i) => read[i]), why: why === '' ? null : `${why}，未添加` };
}

/** 挂上去的文件超了上限时的那句话；没超是 null。 */
export function attachLimit(files: File[]): string | null {
  if (files.length > MAX_ATTACH_FILES) return `一次最多带 ${MAX_ATTACH_FILES} 个文件`;
  if (files.some(file => file.size > MAX_ATTACH_BYTES)) return `单个文件最大 ${fileSize(MAX_ATTACH_BYTES)}`;
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_ATTACH_TOTAL_BYTES) return `一次最多带 ${fileSize(MAX_ATTACH_TOTAL_BYTES)}`;
  return null;
}

/** 一个小输入框自己挂着的文件：选、拖、粘都走 add，挂不上的说一句为什么。主输入框按对话分开存，不走这里。 */
export function useAttached(warn: (text: string) => void) {
  const [files, setFiles] = useState<File[]>([]);
  const held = useRef(files);
  const put = (next: File[]) => { held.current = next; setFiles(next); };
  return {
    files,
    add: async (added: File[]) => {
      const { ok, why } = await readable(added);
      const next = [...held.current, ...ok];
      const over = attachLimit(next);
      warn(over ?? why ?? '');
      if (over === null) put(next);
    },
    remove: (index: number) => { warn(''); put(held.current.filter((_, i) => i !== index)); },
    clear: () => put([]),
  };
}

/** 剪贴板里的文件。Office 里复制的文字会顺带一张截图（同时有 RTF），那是要粘文字的，不算。 */
export function pastedFiles(event: ClipboardEvent): File[] {
  const data = event.clipboardData;
  return data.types.includes('text/rtf') ? [] : [...data.files];
}

/** 发给 core 的样子。FileReader 给的是 data:…;base64,xxxx，逗号后面才是内容。 */
export async function encodeFile(file: File): Promise<OutgoingFile> {
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('无法读取文件'));
    reader.readAsDataURL(file);
  });
  return { name: file.name, data: url.slice(url.indexOf(',') + 1) };
}
