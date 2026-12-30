// PDF 的画法：右栏预览里一页接一页的纸，和任务详情里第一页的缩略。pdf.js 一两 MB，只有这个文件引它，由 pdf-view.tsx 用到才取。
// 不引 react：引了公用代码会被拆出小包，首屏多发一个请求。
import { getDocument, GlobalWorkerOptions, PDFWorker, TextLayer, version } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { listenPinch, scaleAbout } from './pinch.ts';
import { pageAt, readingLine } from './pdf-place.ts';

GlobalWorkerOptions.workerSrc = workerUrl;
// 字表、替补字体、扫描件的解码器，vite.config.ts 原样放进这个带版本号的文件夹，pdf.js 用到哪个取哪个。
const KIT = `${import.meta.env.BASE_URL}assets/pdfjs-${version}/`;
// 再大一张画布就吃一两百 MB 内存，WebKit 单边过 16384 直接画不出来；到顶以后宁可糊一点。
const MAX_PIXELS = 2 ** 25;
const MAX_SIDE = 16384;
const MAX_ZOOM = 4;
// 拖宽、捏合停下来这么久，才按新大小重画；没停时先拉伸着旧的。
const SETTLE = 150;
// 走近后待够这么久才画：拖着滚动条一路飞过去的几百页不画，不然滚动会卡。
const LINGER = 80;

// 解析放在一个后台线程里，几份 PDF 共用；每份的内存随它自己收掉。
let worker: PDFWorker | undefined;
const load = (url: string, more = {}) => getDocument({
  url, worker: worker ??= new PDFWorker(), cMapUrl: `${KIT}cmaps/`, standardFontDataUrl: `${KIT}standard_fonts/`, wasmUrl: `${KIT}wasm/`, iccUrl: `${KIT}iccs/`, ...more,
});

/** 一页在屏幕上占 width × height 时画布的宽：按设备像素比，不超上限。 */
const dotsFor = (width: number, height: number) =>
  Math.round(width * Math.min(devicePixelRatio, Math.sqrt(MAX_PIXELS / (width * height)), MAX_SIDE / Math.max(width, height)));

/** 按 dots 个点宽画一页。 */
function paint(page: PDFPageProxy, dots: number): { canvas: HTMLCanvasElement; task: RenderTask } {
  const viewport = page.getViewport({ scale: dots / page.getViewport({ scale: 1 }).width });
  const canvas = document.createElement('canvas');
  canvas.width = dots;
  canvas.height = Math.round(viewport.height);
  return { canvas, task: page.render({ canvas, viewport }) };
}

/** 一张纸。走近了才画，走远了把画布还回去，几百页也只占眼前几页的内存。 */
class Sheet {
  readonly el = document.createElement('div');
  private page: PDFPageProxy | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private text: { el: HTMLElement; layer: TextLayer } | null = null;
  private task: RenderTask | null = null;
  /** 每画一次、每走远一次加一，晚到的上一次就认得出来。 */
  private turn = 0;
  private wait = 0;

  readonly n: number;
  private readonly doc: PDFDocumentProxy;

  constructor(doc: PDFDocumentProxy, n: number) {
    this.doc = doc;
    this.n = n;
    this.el.className = 'pdf-page';
    this.el.setAttribute('role', 'group');
    this.el.setAttribute('aria-label', `第 ${n} 页`);
  }

  shape(width: number, height: number) {
    this.el.style.setProperty('--w', String(width));
    this.el.style.setProperty('--h', String(height));
  }

  /** 文字层的字号和位置都乘这个倍数，改了就跟着纸一起变，不用重排。 */
  fit() {
    if (this.page) this.el.style.setProperty('--total-scale-factor', String(this.el.getBoundingClientRect().width / this.page.getViewport({ scale: 1 }).width * this.page.userUnit));
  }

  come() { this.wait = window.setTimeout(() => void this.draw(), LINGER); }

  async draw() {
    const turn = ++this.turn;
    this.task?.cancel();
    try {
      const page = this.page ??= await this.doc.getPage(this.n);
      if (turn !== this.turn) return;
      this.fit();
      const { width, height } = this.el.getBoundingClientRect();
      const dots = dotsFor(width, height);
      if (dots > 0 && this.canvas?.width !== dots) {
        const { canvas, task } = paint(page, dots);
        this.task = task;
        await task.promise;
        if (turn !== this.turn) { canvas.width = 0; return; }
        // 画完再换上，重画时不闪白。
        this.dropCanvas();
        this.canvas = canvas;
        this.el.prepend(canvas);
      }
      if (this.text) return;
      const words = await page.getTextContent({ includeMarkedContent: true, disableNormalization: true });
      if (turn !== this.turn) return;
      const el = document.createElement('div');
      el.className = 'pdf-text';
      // 同一个 sans-serif，中文页面和没写语言的画布取的是两款字，量出来的宽就对不上。
      el.lang = words.lang ?? '';
      this.text = { el, layer: new TextLayer({ textContentSource: words, container: el, viewport: page.getViewport({ scale: 1 }) }) };
      this.el.append(el);
      await this.text.layer.render();
      const end = document.createElement('div');
      end.className = 'pdf-end';
      el.append(end);
    } catch (error) {
      // 走远了、又要重画，前一次都会以「取消」收场；真画坏的那一页留白纸，别的页照看。
      if (turn === this.turn) console.error(`PDF 第 ${this.n} 页画不出来`, error);
    }
  }

  /** all：整份都不看了。平时选区还连着这一页的话字得留下，不然滚远了选中的就少一截。 */
  leave(all = false) {
    this.turn++;
    clearTimeout(this.wait);
    this.task?.cancel();
    this.dropCanvas();
    if (this.text && (all || !document.getSelection()?.containsNode(this.text.el, true))) {
      this.text.layer.cancel();
      this.text.el.remove();
      this.text = null;
    }
    this.page?.cleanup();
  }

  private dropCanvas() {
    if (!this.canvas) return;
    // WebKit 不等回收，宽归零当场还内存。
    this.canvas.width = 0;
    this.canvas.remove();
    this.canvas = null;
  }
}

export type Say = {
  onPage: (at: { n: number; total: number }) => void;
  /** 纸的大小变了，量好的选区位置作废。 */
  onShift: () => void;
  onFail: (error: unknown) => void;
};

/** 把整份铺进 root，在 box 里滚。返回的函数全收掉。 */
function lay(doc: PDFDocumentProxy, first: PDFPageProxy, box: HTMLElement, root: HTMLElement, say: Say): () => void {
  const total = doc.numPages;
  const sheets = Array.from({ length: total }, (_, i) => new Sheet(doc, i + 1));
  const of = new Map<Element, Sheet>(sheets.map(s => [s.el, s]));
  const near = new Set<Sheet>();
  const elAt = (y: number) => { const i = pageAt(total, n => (sheets[n] as Sheet).el.offsetTop, y); return { i, el: (sheets[i] as Sheet).el }; };
  // 先都当和第一页一样大，再挨个问：等问完几百页才出第一页太久。
  const guess = first.getViewport({ scale: 1 });
  for (const s of sheets) s.shape(guess.width, guess.height);
  root.append(...sheets.map(s => s.el));

  // 眼前顶上是第几张纸的几分之几；停在最上面时是 null。纸的大小一变就照它摆回去。
  let held = null as { i: number; el: HTMLElement; at: number } | null;
  let side = .5;
  let width = 0;
  // 自己摆的那一下不算主人滚的：重记的话取整误差会攒起来，拖过去再拖回来就回不到原处。
  let placed = { top: -1, left: -1 };
  const take = () => {
    const { i, el } = elAt(box.scrollTop);
    held = box.scrollTop > 0 ? { i, el, at: (box.scrollTop - el.offsetTop) / el.offsetHeight } : null;
    side = (box.scrollLeft + box.clientWidth / 2) / box.scrollWidth;
  };
  const keep = () => {
    box.scrollTop = held ? held.el.offsetTop + held.at * held.el.offsetHeight : 0;
    box.scrollLeft = side * box.scrollWidth - box.clientWidth / 2;
    placed = { top: box.scrollTop, left: box.scrollLeft };
  };
  let seen = -1;
  const report = () => {
    const { i } = elAt(readingLine(box.scrollTop, box.clientHeight, box.scrollHeight - box.clientHeight));
    if (i !== seen) { seen = i; say.onPage({ n: i + 1, total }); }
  };
  const onScroll = () => {
    // 宽度变了的那一帧滚动事件先到，这时纸已经漂开，记下的不是原处。
    if (box.clientWidth === width && (box.scrollTop !== placed.top || box.scrollLeft !== placed.left)) take();
    report();
  };
  box.addEventListener('scroll', onScroll);

  let settle = 0;
  const resized = new ResizeObserver(() => {
    if (box.clientWidth === 0) return;
    const turned = box.clientWidth !== width;
    width = box.clientWidth;
    for (const s of near) s.fit();
    if (turned) { keep(); say.onShift(); }
    report();
    clearTimeout(settle);
    settle = window.setTimeout(() => { for (const s of near) void s.draw(); }, SETTLE);
  });
  resized.observe(box);
  resized.observe(root);

  const sight = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const s = of.get(target) as Sheet;
      if (isIntersecting) { near.add(s); s.come(); } else if (near.delete(s)) s.leave();
    }
  }, { root: box, rootMargin: '100% 0px' });
  for (const s of sheets) sight.observe(s.el);

  const stopPinch = listenPinch(box, MAX_ZOOM, (zoom, x, y) => {
    scaleAbout(box, elAt(box.scrollTop + y - box.getBoundingClientRect().top).el, x, y, () => root.style.setProperty('--zoom', String(zoom)));
    take();
    say.onShift();
    return true;
  });

  const press = () => { root.dataset.selecting = ''; };
  const lift = () => { delete root.dataset.selecting; };
  // WebKit 光垫着不够，指针一到空白还是选到页尾：把垫底的那块挪到选区正在动的那一头旁边，落在空白上就算选到那儿为止。
  const follow = () => {
    const sel = document.getSelection();
    const span = sel?.focusNode instanceof Text ? sel.focusNode.parentElement : null;
    const end = span?.closest('.pdf-text')?.querySelector('.pdf-end');
    if (root.dataset.selecting === undefined || !sel?.anchorNode || !sel.focusNode || !span || !end) return;
    const order = sel.anchorNode.compareDocumentPosition(sel.focusNode);
    const back = order === 0 ? sel.focusOffset < sel.anchorOffset : (order & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
    if (back) span.before(end); else span.after(end);
  };
  if ('GestureEvent' in window) document.addEventListener('selectionchange', follow);
  root.addEventListener('pointerdown', press);
  for (const type of ['pointerup', 'pointercancel', 'blur'] as const) window.addEventListener(type, lift);

  let live = true;
  void (async () => {
    for (const [i, s] of sheets.entries()) {
      const page = await doc.getPage(s.n).catch((error: unknown) => { if (live) console.error(`PDF 第 ${s.n} 页读不出来`, error); });
      if (!live) return;
      const view = page?.getViewport({ scale: 1 });
      if (!view || (view.width === guess.width && view.height === guess.height)) continue;
      s.shape(view.width, view.height);
      if (held && i <= held.i) keep();
    }
  })();

  return () => {
    live = false;
    clearTimeout(settle);
    resized.disconnect(); sight.disconnect(); stopPinch();
    box.removeEventListener('scroll', onScroll);
    document.removeEventListener('selectionchange', follow);
    for (const type of ['pointerup', 'pointercancel', 'blur'] as const) window.removeEventListener(type, lift);
    for (const s of sheets) s.leave(true);
    root.replaceChildren();
  };
}

/** 打开 url，铺进 root，在 box 里滚。返回的函数把画布、后台任务、整份文档都收掉，之后不再叫 say。 */
export function openPdf(url: string, box: HTMLElement, root: HTMLElement, say: Say): () => void {
  let live = true;
  let clear = () => { /* 还没铺开。 */ };
  const task = load(url);
  task.promise.then(async doc => {
    const first = await doc.getPage(1);
    if (live) clear = lay(doc, first, box, root, say);
  }).catch((error: unknown) => { if (live) say.onFail(error); });
  return () => { live = false; clear(); void task.destroy(); };
}

/** 把第一页画进 el，撑满它的宽。只取这一页用得着的那几段，画完就把整份收掉。 */
export function openCover(url: string, el: HTMLElement, onFail: (error: unknown) => void): () => void {
  let live = true;
  const task = load(url, { disableStream: true, disableAutoFetch: true });
  task.promise.then(async doc => {
    const page = await doc.getPage(1);
    if (!live) return;
    const { width, height } = page.getViewport({ scale: 1 });
    const { canvas, task: painting } = paint(page, dotsFor(el.offsetWidth, el.offsetWidth * height / width));
    await painting.promise;
    if (!live) return;
    el.replaceChildren(canvas);
    void task.destroy();
  }).catch((error: unknown) => { if (live) onFail(error); });
  return () => { live = false; void task.destroy(); };
}
