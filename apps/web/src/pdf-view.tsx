import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { part, reloadForNewBuild } from './later.tsx';
import type { Say } from './pdf.ts';

const pdf = part(() => import('./pdf.ts'), false);

/** 取到包就 open，返回的函数收掉；包还没到就离开了的，不再打开。 */
function start(open: (engine: typeof import('./pdf.ts')) => () => void): () => void {
  let live = true;
  let stop = () => { /* 还没打开。 */ };
  void pdf.get().then(engine => { if (live) stop = open(engine); }, reloadForNewBuild);
  return () => { live = false; stop(); };
}

function whyNot(error: unknown): string {
  console.error('PDF 打不开', error);
  if (!(error instanceof Error)) return '读取失败';
  // 后台线程的脚本取不到，和整个包取不到是一回事。
  if (error.message.includes('fake worker')) void reloadForNewBuild();
  return error.name === 'PasswordException' ? '文件有密码，无法预览' : '读取失败';
}

/** 右栏里的整份 PDF。滚的是外面那个 box，选区从 root 里读，都归预览页管。 */
export function PdfView({ url, box, root, onPage, onShift, onFail }: Omit<Say, 'onFail'> & {
  url: string; box: RefObject<HTMLElement | null>; root: RefObject<HTMLDivElement | null>; onFail: (why: string) => void;
}) {
  const say = useRef({ onPage, onShift, onFail });
  say.current = { onPage, onShift, onFail };
  useEffect(() => start(engine => engine.openPdf(url, box.current as HTMLElement, root.current as HTMLElement, {
    onPage: at => say.current.onPage(at), onShift: () => say.current.onShift(), onFail: error => say.current.onFail(whyNot(error)),
  })), [url, box, root]);
  return <div ref={root} className="pdf" />;
}

/** 缩略：第一页。 */
export function PdfThumb({ url, onFail }: { url: string; onFail: () => void }) {
  const holder = useRef<HTMLSpanElement>(null);
  const fail = useRef(onFail);
  fail.current = onFail;
  useEffect(() => start(engine => engine.openCover(url, holder.current as HTMLElement, error => { whyNot(error); fail.current(); })), [url]);
  return <span ref={holder} className="out-pdf" />;
}
