// 就地改一份文本：SOUL.md、AGENTS.md（按 mtime 认版本），记忆里的档案、偏好（按 hash 认版本）。
import { useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { TextConflictResponse, TextFileResponse, TextName } from '@yuan/shared';
import type { MemoryFileResponse } from '@yuan/shared/memory';
import { TEXT_TITLES } from './agent-pane.tsx';
import { SaveState, useAutosave, type SaveStatus } from './autosave.tsx';
import { DocPage, useDocTools, type DocTools } from './doc-page.tsx';
import type { DocHandle, Slots } from './doc-view.tsx';
import { later } from './later.tsx';
import type { MemFileName } from './route.ts';

const DocView = later(() => import('./doc-view.tsx').then(m => m.DocView));

type Read = (path: string, init?: RequestInit) => Promise<Response>;
type Disk<V> = { text: string; version: V };
type Saved<V> = { ok: V } | { conflict: Disk<V> } | 'failed';

/** 编辑器认的一份文件：怎么读、怎么存、拿什么当版本。 */
type Source<V> = {
  /** 停手就存；false 时只在移开输入框或离开这页时存。 */
  eager: boolean;
  load: () => Promise<Disk<V> | null>;
  /** force 是「用我的」：拿磁盘上的版本当底，盖过去。 */
  save: (text: string, base: V, force: boolean) => Promise<Saved<V>>;
};

function textSource(read: Read, name: TextName): Source<number> {
  return {
    eager: true,
    load: async () => {
      const response = await read(`/api/texts/${name}`);
      if (!response.ok) return null;
      const body = await response.json() as TextFileResponse;
      return { text: body.content, version: body.mtime_ms };
    },
    save: async (content, base, force) => {
      const response = await read(`/api/texts/${name}`, { method: 'PUT', body: JSON.stringify({ content, base_mtime_ms: base, ...(force ? { force } : {}) }) });
      if (response.status === 409) { const { disk } = await response.json() as TextConflictResponse; return { conflict: { text: disk.content, version: disk.mtime_ms } }; }
      if (!response.ok) return 'failed';
      return { ok: (await response.json() as TextFileResponse).mtime_ms };
    },
  };
}

function memorySource(read: Read, file: MemFileName, onSaved: () => void): Source<string> {
  const load = async () => {
    const response = await read(`/api/memory/file?file=${file}`);
    if (!response.ok) return null;
    const body = await response.json() as MemoryFileResponse;
    return { text: body.text, version: body.hash };
  };
  return {
    // 每存一次 core 就提交一次 git，停手就存会刷出一串提交。
    eager: false,
    load,
    save: async (text, base) => {
      const response = await read('/api/memory/edit', { method: 'POST', body: JSON.stringify({ file, base_hash: base, text }) });
      // 冲突只回新 hash，磁盘上的内容再读一次。
      if (response.status === 409) { const disk = await load(); return disk ? { conflict: disk } : 'failed'; }
      if (!response.ok) return 'failed';
      onSaved();
      return { ok: (await response.json() as { hash: string }).hash };
    },
  };
}

type TextFile<V> = {
  state: 'loading' | 'failed' | 'ready'; text: string; rev: number; disk: Disk<V> | null; save: ReturnType<typeof useAutosave>;
  edit: (text: string) => void; useDisk: () => void; useMine: () => Promise<void>;
};
/** 一份文件的读、存、撞车。别处同时改了，两边都留着让你挑。stamp 变了、窗口回到前台都再看一眼磁盘。 */
function useTextFile<V>(source: Source<V>, stamp = ''): TextFile<V> {
  const [state, setState] = useState<TextFile<V>['state']>('loading');
  const [text, setText] = useState('');
  const [rev, setRev] = useState(0);
  const [disk, setDisk] = useState<Disk<V> | null>(null);
  const base = useRef<V | null>(null);
  const saved = useRef('');
  const now = useRef('');
  const epoch = useRef(0);
  const put = async (content: string, from: V, force: boolean) => {
    const mine = epoch.current;
    const result = await source.save(content, from, force);
    // 选了「用磁盘上的」之前发出的：回来什么都不改，免得又挂出冲突或把旧草稿记成已存。
    if (mine !== epoch.current) return 'conflict' as const;
    if (result === 'failed') return 'failed' as const;
    if ('conflict' in result) { setDisk(result.conflict); return 'conflict' as const; }
    base.current = result.ok;
    saved.current = content;
    setDisk(null);
    return 'ok' as const;
  };
  const save = useAutosave(content => put(content, base.current as V, false));
  const take = (body: Disk<V>) => { base.current = body.version; saved.current = body.text; now.current = body.text; setText(body.text); setRev(n => n + 1); };
  const load = async (initial: boolean) => {
    const body = await source.load();
    if (!body) { if (initial) setState('failed'); return; }
    // 磁盘被别处改了且我这边没动过：直接换成新的。
    if (initial || (body.version !== base.current && now.current === saved.current)) { take(body); setState('ready'); }
  };
  const ready = state === 'ready';
  useEffect(() => { void load(!ready); }, [stamp]);
  useEffect(() => {
    const onFocus = () => void load(false);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  });
  return {
    state, text, rev, disk, save,
    edit: next => { now.current = next; setText(next); if (source.eager) save.change(next); else save.hold(next); },
    useDisk: () => { if (disk) { epoch.current++; save.reset(); take(disk); setDisk(null); } },
    useMine: async () => { if (disk) await put(now.current, disk.version, true); },
  };
}

function DiskNote<V>({ file }: { file: TextFile<V> }) {
  return file.disk && <p className="disk-note" role="alert"><span className="disk-warn">磁盘上的更新</span>
    <button type="button" className="link-btn" onClick={file.useDisk}>用磁盘上的</button>
    <button type="button" className="link-btn" onClick={() => void file.useMine()}>用我的</button></p>;
}

/** 人设、规矩：停手就存。 */
export function TextEditor({ name, read, onBack }: { name: TextName; read: Read; onBack: () => void }) {
  const title = TEXT_TITLES[name];
  const file = useTextFile(textSource(read, name));
  const handle = useRef<DocHandle>(null);
  const tools = useDocTools(handle);
  return <DocPage title={title} className="text-editor" attrs={{ 'data-text': name }} backLabel="返回资料" onBack={onBack} mode="doc" tools={file.state === 'ready' ? tools : undefined}
    tail={<SaveState status={file.save.status} onRetry={() => file.save.retry(file.text)} />}>
    {file.state === 'failed' && <p className="ws-empty" role="alert">读取失败</p>}
    {file.state === 'loading' && <p className="ws-empty" role="status">正在读{title}</p>}
    {file.state === 'ready' && <>
      <DiskNote file={file} />
      <DocView mode="doc" label={`${title} 内容`} value={file.text} rev={file.rev} handle={handle}
        onChange={file.edit} onBlur={file.save.flush} onActive={active => tools.use(handle, active)} />
    </>}
  </DocPage>;
}

const MEM_TITLES: Record<MemFileName, string> = { 'profile.md': '档案', 'preferences.md': '偏好' };

/** 编辑器正文里留的空位，和要画进去的东西。 */
function useSlots(): [Slots, ReactNode] {
  const [filled, setFilled] = useState<ReadonlyMap<HTMLElement, ReactNode>>(new Map());
  const [slots] = useState<Slots>(() => ({
    put: (el, node) => setFilled(all => new Map(all).set(el, node)),
    drop: el => setFilled(all => new Map([...all].filter(([at]) => at !== el))),
  }));
  return [slots, [...filled].map(([el, node]) => createPortal(node, el))];
}

/** 记忆里的档案、偏好：就在记忆页里写，离手时存，存上了记忆重读。 */
export function MemoryDoc({ name, read, stamp, handle, tools, sources, renderSource, onSaved, onStatus }: {
  name: MemFileName; read: Read; stamp: string; handle: RefObject<DocHandle | null>; tools: DocTools;
  sources: ReadonlySet<string>; renderSource: (id: string) => ReactNode; onSaved: () => void;
  onStatus: (name: MemFileName, status: SaveStatus, retry: () => void) => void;
}) {
  const title = MEM_TITLES[name];
  const file = useTextFile(memorySource(read, name, onSaved), stamp);
  const { status, retry } = file.save;
  const { text } = file;
  const [slots, inside] = useSlots();
  useEffect(() => { onStatus(name, status, () => retry(text)); }, [name, status, retry, text, onStatus]);
  return <section className="ws-group mem-doc" aria-label={title} data-memfile={name}>
    <h3 className="ws-group-title">{title}</h3>
    {file.state === 'failed' && <p className="form-error" role="alert">读取失败</p>}
    {file.state === 'ready' && <>
      <DiskNote file={file} />
      <DocView mode="memory" label={`${title} 内容`} placeholder="写一条" value={text} rev={file.rev} handle={handle} sources={sources} renderSource={renderSource} slots={slots}
        onChange={file.edit} onBlur={file.save.flush} onActive={active => tools.use(handle, active)} />
      {inside}
    </>}
  </section>;
}
