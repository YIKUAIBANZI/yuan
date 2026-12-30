import { getDocumentProxy, extractText } from 'unpdf';
import { providerKey, withTimeout, type WebDeps } from './search.ts';

/** 照浏览器的样子要网页，不然不少站直接挡。 */
export const BROWSER_HEADERS = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' };
const THIN = 200;

/** <html>、<body> 可以不写，浏览器会补，linkedom 不补，正文就落在 body 外面读不到。 */
function withBody(html: string): string {
  if (/<html[\s>]/i.test(html) && /<body[\s>]/i.test(html)) return html;
  const inner = html.replace(/<!doctype[^>]*>|<\/?(?:html|head|body)(?:\s[^>]*)?>/gi, '');
  const title = /<title[\s>][\s\S]*?<\/title>/i.exec(inner)?.[0] ?? '';
  return `<!doctype html><html><head>${title}</head><body>${inner.replace(title, '')}</body></html>`;
}

export async function htmlToMarkdown(source: string): Promise<string> {
  // 解析网页的三个包加载要两百毫秒，读到网页才用得上。
  const [{ Readability }, { parseHTML }, { NodeHtmlMarkdown }] = await Promise.all([import('@mozilla/readability'), import('linkedom'), import('node-html-markdown')]);
  const toMarkdown = new NodeHtmlMarkdown({ useInlineLinks: true });
  const html = withBody(source);
  const article = new Readability(parseHTML(html).document as unknown as Document).parse();
  const main = article?.content ? toMarkdown.translate(article.content).trim() : '';
  if (main.length >= THIN) return main;
  // 正文取不出来（列表页、单页应用外壳）就整页转。
  const body = parseHTML(html).document.body.innerHTML;
  return toMarkdown.translate(body).trim();
}

export async function pdfToText(buf: ArrayBuffer | Uint8Array): Promise<string> {
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(buf)), { mergePages: false });
  return text.map((t, i) => `第 ${i + 1} 页\n${t.trim()}`).join('\n\n');
}

/** 直连读不动时的兜底。没配 key 或 Tavily 也没读出来，回 undefined。 */
async function viaTavily(url: string, deps: WebDeps, signal: AbortSignal): Promise<string | undefined> {
  const key = await providerKey('tavily', deps);
  if (!key) return undefined;
  const res = await fetch(`${deps.config.search.tavily.base_url}/extract`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls: [url], format: 'markdown', extract_depth: 'advanced' }),
    signal: withTimeout(signal),
  });
  // 200 里也可能是失败（failed_results）：只认真拿到正文的。
  const body = res.ok ? ((await res.json()) as { results?: { raw_content?: string }[] }) : {};
  return body.results?.[0]?.raw_content?.trim() || undefined;
}

export async function readPage(url: string, deps: WebDeps, signal: AbortSignal): Promise<{ finalUrl: string; text: string; via: 'direct' | 'tavily' }> {
  const res = await fetch(url, {
    headers: { ...BROWSER_HEADERS, Accept: 'text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.9, */*;q=0.5' },
    signal: withTimeout(signal),
  });
  if (res.status === 403 || res.status === 429) {
    const text = await viaTavily(url, deps, signal);
    if (!text) throw new Error('这个站挡机器读取，读不了');
    return { finalUrl: url, text, via: 'tavily' };
  }
  if (res.status === 404) throw new Error('地址不存在。别猜路径：用 domains 限定这个站再搜，或读它的 /llms.txt。');
  if (!res.ok) throw new Error(`网页打不开：HTTP ${res.status}`);

  const finalUrl = res.url || url;
  const type = (res.headers.get('content-type') ?? '').replace(/;.*/, '').trim().toLowerCase();
  if (type === 'text/html' || type === 'application/xhtml+xml') {
    const html = await res.text();
    const text = await htmlToMarkdown(html);
    if (text.length >= THIN || !/<script/i.test(html)) return { finalUrl, text, via: 'direct' };
    // 字很少又带脚本：多半是要跑脚本的外壳，试一次抽取；抽不出来，本来就短的页面照原样给。
    const rendered = await viaTavily(url, deps, signal);
    if (rendered) return { finalUrl, text: rendered, via: 'tavily' };
    if (!text) throw new Error('这页要跑脚本才有内容，读不了');
    return { finalUrl, text, via: 'direct' };
  }
  if (type === 'application/pdf') return { finalUrl, text: await pdfToText(await res.arrayBuffer()), via: 'direct' };
  if (type.startsWith('text/') || type.includes('json') || type.includes('xml')) return { finalUrl, text: await res.text(), via: 'direct' };
  throw new Error(`这个网页不是文字，读不了（${type || '未知类型'}）`);
}
