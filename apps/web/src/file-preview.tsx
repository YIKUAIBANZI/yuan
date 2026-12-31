import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, KeyboardEvent } from 'react';
import type { FileView } from '@yuan/shared';
import { imeKey } from './ime.ts';
import { revealFile } from './file-card.tsx';
import { fileUrl, filesChanged } from './file-url.ts';
import { useHoldPlace } from './hold-place.ts';
import { Icon } from './icon.tsx';
import { fileSize, previewKind } from './format.ts';
import { useMachine } from './machine.ts';
import { Markdown } from './markdown.tsx';
import { useImageZoom } from './image-zoom.ts';
import { joinLines } from './pdf-place.ts';
import { PdfView } from './pdf-view.tsx';
import { quoteBody, type Quote } from './quote-body.ts';
import { tryWrite } from './settings/use-settings.ts';
import { TooLong, overAbout } from './too-long.tsx';
import { useZoom } from './use-zoom.ts';

type Read = (path: string, init?: RequestInit) => Promise<Response>;
/** 选中的一段和它在 .preview-scroll 里的位置：x 是末尾的横坐标，below 是末行底，above 是首行顶。 */
type Pick = { text: string; x: number; below: number; above: number };

let quoteSeq = 0;
// 纯文本每五十行一个文本节点，排出来一样：几千行放在一个节点里，记一次眼前那个字（hold-place.ts）要量十几毫秒，滚动会掉帧。
const LINES = /(?:[^\n]*\n){1,50}|[^\n]+$/g;

/** 网页里报上来的消息是外面来的，在这儿验一次形状。 */
function framePick(data: unknown): Pick | null | undefined {
  if (typeof data !== 'object' || data === null || !('yuanPick' in data)) return undefined;
  const p = data.yuanPick;
  if (p === null) return null;
  if (typeof p !== 'object') return undefined;
  const { text, x, below, above } = p as Record<string, unknown>;
  return typeof text === 'string' && typeof x === 'number' && typeof below === 'number' && typeof above === 'number' ? { text, x, below, above } : undefined;
}

/**
 * 右栏文件预览。Markdown 排好版，别的文本原样等宽，网页放进沙盒里跑，PDF 一页接一页，图片和视频直接看，其余去系统的文件管理器。
 * 能放大到盖住整个窗口；文本、PDF 和网页里选中一段能「加到对话」，带着评论和底下那句一起发给元。
 */
export function FilePreview({ id, read, open, onBack, onSay, quotes, onQuotes }: {
  id: string; read: Read; open: boolean; onBack: () => void; onSay: (name: string, text: string) => void;
  quotes: Quote[]; onQuotes: (update: (quotes: Quote[]) => Quote[]) => void;
}) {
  const { files } = useMachine();
  const show = `在${files}中显示`;
  const [got, setGot] = useState<FileView | 'fail' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const file = got === 'fail' ? null : got;
  const [say, setSay] = useState('');
  const [text, setText] = useState<{ body: string; cut: boolean } | 'fail' | null>(null);
  const [pick, setPick] = useState<Pick | null>(null);
  const [page, setPage] = useState<{ n: number; total: number } | null>(null);
  const [ratio, setRatio] = useState<number | null>(null);
  /** 这一种能看，但这一份看不了：PDF 有密码、视频放不了。 */
  const [refused, setRefused] = useState<string | null>(null);
  const kind = file ? previewKind(file.name) : 'none';
  const scrollRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const fresh = useRef<string | null>(null);
  useHoldPlace(scrollRef, () => false, useRef(0), kind !== 'pdf');
  const [big, setBig] = useZoom(scrollRef, () => inputRef.current?.focus());
  // 换了一份文件后，上一份晚到的回应不认。
  useEffect(() => {
    let current = true;
    setGot(null); setText(null); setError(null); setPage(null); setRatio(null); setRefused(null);
    void read(fileUrl(id)).then(async r => {
      const v = r.ok ? await r.json() as FileView : 'fail';
      if (!current) return;
      setGot(v);
      if (v === 'fail' || !v.exists || previewKind(v.name) !== 'text') return;
      const raw = await read(fileUrl(id, '/raw')).catch(() => null);
      const body = raw?.ok ? { body: await raw.text(), cut: raw.headers.get('x-truncated') === '1' } : 'fail';
      if (current) setText(body);
    }).catch(() => { if (current) setGot('fail'); });
    return () => { current = false; };
  }, [id, read]);
  // 收起右栏就退出放大，下次打开回到右栏里；视频跟着停，不在看不见的地方出声。
  useEffect(() => { if (!open) { setBig(false); videoRef.current?.pause(); } }, [open]);
  // 放大和缩回去版面全变了，选区的位置作废。
  useEffect(() => { setPick(null); }, [big]);

  // 文本预览的选区：松手或松键时看一眼，只认碰到正文的；选区没了药丸就走。
  useEffect(() => {
    // 网页的选区不在这个文档里，由下面的 message 管。
    const look = () => {
      if (frameRef.current) return;
      const sel = document.getSelection();
      const body = bodyRef.current, box = scrollRef.current;
      if (!sel || sel.isCollapsed || !body || !box || !sel.getRangeAt(0).intersectsNode(body)) { setPick(null); return; }
      let range = sel.getRangeAt(0);
      // 三击末段、拖过了头，选区的一头会落到正文外面：收回正文里再读，不然会把底下引用卡的字也带上。
      if (!body.contains(range.startContainer) || !body.contains(range.endContainer)) {
        range = range.cloneRange();
        if (!body.contains(range.startContainer)) range.setStart(body, 0);
        if (!body.contains(range.endContainer)) range.setEnd(body, body.childNodes.length);
        sel.removeAllRanges(); sel.addRange(range);
      }
      const words = (box.dataset.kind === 'pdf' ? joinLines(sel.toString()) : sel.toString()).trim();
      if (words === '') { setPick(null); return; }
      const all = range.getClientRects(), whole = range.getBoundingClientRect();
      const end = all[all.length - 1] ?? whole, frame = box.getBoundingClientRect();
      const dy = box.scrollTop - frame.top, dx = box.scrollLeft - frame.left;
      setPick({ text: words, x: end.right + dx, below: end.bottom + dy, above: whole.top + dy });
    };
    const drop = () => { const sel = document.getSelection(); if (!frameRef.current && (!sel || sel.isCollapsed)) setPick(null); };
    document.addEventListener('pointerup', look);
    document.addEventListener('keyup', look);
    document.addEventListener('selectionchange', drop);
    return () => { document.removeEventListener('pointerup', look); document.removeEventListener('keyup', look); document.removeEventListener('selectionchange', drop); };
  }, []);
  // 网页预览的选区由沙盒里的脚本报上来，只收这个 iframe 发的。
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      if (typeof event.data === 'object' && event.data !== null && 'yuanEsc' in event.data) { setBig(false); return; }
      const p = framePick(event.data);
      if (p !== undefined) setPick(p);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);
  // 药丸放在选区末尾下面；底下放不下就翻到首行上面；左右不出框。
  useLayoutEffect(() => {
    const pill = pillRef.current, box = scrollRef.current;
    if (!pill || !box || !pick) return;
    const left = Math.min(Math.max(pick.x - pill.offsetWidth / 2, box.scrollLeft), box.scrollLeft + box.clientWidth - pill.offsetWidth);
    const flip = pick.below + pill.offsetHeight * 2 > box.scrollTop + box.clientHeight;
    pill.style.left = `${left}px`;
    pill.style.top = `${flip ? pick.above : pick.below}px`;
    pill.toggleAttribute('data-flip', flip);
  }, [pick]);

  useImageZoom(scrollRef, kind === 'image');
  const md = file !== null && /\.(md|markdown)$/i.test(file.name);
  const reveal = () => { setError(null); void revealFile(read, id).then(ok => setError(ok ? null : '无法打开')); };
  // 归档了就不在任务详情里列，预览跟着关掉。
  const archive = () => void tryWrite(read, fileUrl(id, '/archive'), 'POST').then(why => { if (why !== null) { setError(why); return; } filesChanged(); onBack(); });
  const add = () => {
    if (!pick) return;
    const quote = { id: `q${++quoteSeq}`, text: pick.text, note: '' };
    fresh.current = quote.id;
    onQuotes(qs => [...qs, quote]);
    document.getSelection()?.removeAllRanges();
    frameRef.current?.contentWindow?.postMessage('yuan-clear', '*');
    setPick(null);
  };
  const note = (qid: string, value: string) => onQuotes(qs => qs.map(q => q.id === qid ? { ...q, note: value } : q));
  const noteKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || imeKey(event)) return;
    if (event.metaKey || event.ctrlKey) { event.preventDefault(); formRef.current?.requestSubmit(); return; }
    if (!event.shiftKey) { event.preventDefault(); inputRef.current?.focus(); }
  };
  const ready = say.trim() !== '' || quotes.length > 0;
  const body = quoteBody(quotes, say.trim());
  const over = file ? overAbout('file', file.name, body) : 0;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready || !file || over > 0) return;
    onSay(file.name, body);
    setSay(''); onQuotes(() => []); setBig(false);
  };
  return <section className="thread file-preview" aria-label={file?.name ?? '文件'} data-zoom={big || undefined}>
    <header className="thread-head" data-drag={big ? '' : undefined}>
      <button type="button" className="icon-btn" aria-label="返回" title="返回" onClick={onBack}><Icon name="back" /></button>
      <div className="thread-heading">
        <h2 className="thread-title"><span className="thread-title-text">{file?.name ?? ''}</span></h2>
        {file && <p className="thread-sub" role={error ? 'alert' : undefined}>{file.exists ? error ?? `${fileSize(file.size)}${page ? ` · ${page.n} / ${page.total} 页` : ''}` : '已不存在'}</p>}
      </div>
      {file?.exists && <button type="button" className="icon-btn" aria-label={big ? '缩小' : '放大'} title={big ? '缩小' : '放大'} onClick={() => setBig(b => !b)}><Icon name={big ? 'shrink' : 'expand'} /></button>}
      {file?.exists && <button type="button" className="icon-btn" aria-label={show} title={show} onClick={reveal}><Icon name="folder" /></button>}
      {file?.archived_at === null && <button type="button" className="icon-btn" aria-label="归档" title="归档" onClick={archive}><Icon name="archive" /></button>}
    </header>
    <div className="preview-scroll" ref={scrollRef} data-kind={file?.exists && !refused ? kind : undefined}>
      {got === 'fail' && <p className="preview-note" role="alert">读取失败</p>}
      {file?.exists && kind === 'image' && text !== 'fail' && <img className="preview-image" src={fileUrl(id, '/raw')} alt={file.name} onError={() => setText('fail')} />}
      {file?.exists && (kind === 'none' || refused) && <div className="preview-note" role={refused ? 'alert' : undefined}>
        <p>{refused ?? '不支持预览此类文件'}</p>
        <button type="button" className="btn" onClick={reveal}>{show}</button>
      </div>}
      {file?.exists && kind !== 'none' && text === 'fail' && <p className="preview-note" role="alert">读取失败</p>}
      {file?.exists && kind === 'text' && text && text !== 'fail' && <div ref={bodyRef} className={md ? 'preview' : 'preview preview-plain'}>
        {md ? <Markdown text={text.body} /> : text.body.match(LINES)}
        {text.cut && <p className="preview-more">内容未完，请在{files}中查看</p>}
      </div>}
      {file?.exists && kind === 'pdf' && !refused && <PdfView url={fileUrl(id, '/raw')} box={scrollRef} root={bodyRef} onPage={setPage} onShift={() => setPick(null)} onFail={setRefused} />}
      {file?.exists && kind === 'video' && !refused && <video ref={videoRef} className="preview-video" aria-label={file.name} src={fileUrl(id, '/raw')} controls playsInline preload="metadata" style={{ '--ratio': ratio } as CSSProperties}
        // 画面解不了、只有声音能放的，浏览器不报错，尺寸是 0。
        onLoadedMetadata={({ currentTarget: v }) => { if (v.videoWidth === 0) setRefused('无法播放'); else setRatio(v.videoWidth / v.videoHeight); }} onError={() => setRefused('无法播放')} />}
      {file?.exists && file.page && <iframe ref={frameRef} className="preview-web" title={file.name} sandbox="allow-scripts" src={file.page} />}
      {pick && <button ref={pillRef} type="button" className="quote-pick" onPointerDown={event => event.preventDefault()} onClick={add}><Icon name="quote" />加到对话</button>}
    </div>
    <TooLong className="thread-error" over={over} />
    {file && <form ref={formRef} className="thread-input preview-form" onSubmit={submit}>
      <div className="bar preview-bar">
        {quotes.length > 0 && <ul className="quotes">
          {quotes.map(q => <li key={q.id} className="quote-card" data-quote-id={q.id}>
            <div className="quote-main">
              <p className="quote-text">{q.text}</p>
              <textarea className="quote-note" aria-label="评论" placeholder="评论" rows={1} value={q.note}
                ref={el => { if (el && fresh.current === q.id) { fresh.current = null; el.focus(); } }}
                onChange={event => note(q.id, event.target.value)} onKeyDown={noteKey} />
            </div>
            <button type="button" className="chip-x quote-remove" aria-label="去掉这条" title="去掉这条" onClick={() => onQuotes(qs => qs.filter(x => x.id !== q.id))}><Icon name="close" /></button>
          </li>)}
        </ul>}
        <div className="preview-row">
          <input ref={inputRef} className="bar-input" aria-label="对这份产出说一句" placeholder="对这份产出说一句" value={say} onChange={event => setSay(event.target.value)} />
          {ready && <button className="bar-go" type="submit" aria-label="发送" title="发送" disabled={over > 0}><Icon name="send" /></button>}
        </div>
      </div>
    </form>}
  </section>;
}
