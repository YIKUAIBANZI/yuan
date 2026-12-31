import type { ChannelCaps } from '@yuan/shared';
import { bubbles } from '@yuan/shared/bubbles';

type Format = ChannelCaps['format'];
type Block = { render: (src: string) => string; units: (src: string) => string[]; src: string };

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const attr = (s: string) => esc(s).replace(/"/g, '&quot;');

// 元写的 Markdown 只用到这几样：标题、列表、粗体、斜体、行内代码、代码块、链接。
function inline(text: string, format: Format): string {
  const plain = format === 'html' ? esc : (s: string) => s;
  const bold = (s: string) => (format === 'html' ? `<b>${s}</b>` : format === 'whatsapp' ? `*${s}*` : s);
  const italic = (s: string) => (format === 'html' ? `<i>${s}</i>` : format === 'whatsapp' ? `_${s}_` : s);
  // 认标记只看 seen：和原文一样长，认过的那段涂成点，后面的规则就不会再碰它。输出一律从原文和 done 取，正文里有什么字符都不会和记号撞。
  let seen = text;
  let done: { from: number; to: number; out: string }[] = [];
  const range = (from: number, to: number): string => {
    const mark = (rule: RegExp, render: (at: number, m: RegExpExecArray) => string) => {
      for (const m of seen.slice(from, to).matchAll(rule)) {
        const start = from + m.index; const end = start + m[0].length;
        const out = render(start, m);
        done = [...done.filter(d => d.from < start || d.to > end), { from: start, to: end, out }];
        seen = seen.slice(0, start) + '.'.repeat(end - start) + seen.slice(end);
      }
    };
    mark(/`([^`\n]+)`/g, (at, m) => {
      const c = text.slice(at + 1, at + m[0].length - 1);
      return format === 'html' ? `<code>${esc(c)}</code>` : format === 'whatsapp' ? `\`${c}\`` : c;
    });
    mark(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (at, m) => {
      const [, t = '', u = ''] = m;
      const label = range(at + 1, at + 1 + t.length); const link = at + t.length + 3;
      const url = text.slice(link, link + u.length);
      return format === 'html' ? `<a href="${attr(url)}">${label}</a>` : format === 'whatsapp' ? `${label} (${url})` : `${label} ${url}`;
    });
    mark(/\*\*(?=\S)(.+?)(?<=\S)\*\*|__(?=\S)(.+?)(?<=\S)__/g, (at, m) => bold(range(at + 2, at + m[0].length - 2)));
    mark(/(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/g, (at, m) => italic(range(at + 1, at + m[0].length - 1)));
    mark(/(?<!\w)_(?=[^\s_])(.+?)(?<=[^\s_])_(?!\w)/g, (at, m) => italic(range(at + 1, at + m[0].length - 1)));
    let out = ''; let at = from;
    for (const d of done.filter(x => x.from >= from && x.to <= to).sort((x, y) => x.from - y.from)) { out += plain(text.slice(at, d.from)) + d.out; at = d.to; }
    return out + plain(text.slice(at, to));
  };
  return range(0, text.length);
}

function renderPara(src: string, format: Format): string {
  if (format === 'markdown') return src.trim();
  return src.split('\n').map((line) => {
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      const t = inline(heading[1] ?? '', format);
      return format === 'html' ? `<b>${t}</b>` : format === 'whatsapp' ? `*${t}*` : t;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) return `${bullet[1]}- ${inline(bullet[2] ?? '', format)}`;
    return inline(line, format);
  }).join('\n').trim();
}

function renderCode(body: string, lang: string, format: Format): string {
  const text = body.replace(/\n$/, '');
  if (format === 'html') return `<pre><code${lang ? ` class="language-${attr(lang)}"` : ''}>${esc(text)}</code></pre>`;
  if (format === 'plain') return text;
  return `\`\`\`${format === 'markdown' ? lang : ''}\n${text}\n\`\`\``;
}

function parse(text: string, format: Format): Block[] {
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    const src = para.join('\n');
    if (src.trim()) blocks.push({ src, render: (s) => renderPara(s, format), units: sentences });
    para = [];
  };
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const fence = /^\s*```(\S*)\s*$/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i] ?? ''); i++) body.push(lines[i] ?? '');
      const lang = fence[1] ?? '';
      blocks.push({ src: body.join('\n'), render: (s) => renderCode(s, lang, format), units: (s) => s.split(/(?<=\n)/) });
    } else if (line.trim() === '') flush();
    else para.push(line);
  }
  flush();
  return blocks;
}

// 句末（。！？.!? 后跟空白或结尾）和换行都是可切点；标点留在前一句。
function sentences(src: string): string[] {
  return src.match(/[^\n]*?(?:[。！？!?]+|\.(?=\s|$)|\n|$)/g)?.filter(Boolean) ?? [];
}

function splitBlock(block: Block, max: number): string[] {
  const out: string[] = [];
  let cur = '';
  const emit = () => { const r = block.render(cur); if (r) out.push(r); cur = ''; };
  for (const unit of block.units(block.src)) {
    if (block.render(cur + unit).length <= max) { cur += unit; continue; }
    emit();
    if (block.render(unit).length <= max) { cur = unit; continue; }
    // 一句话本身超长：硬切，按字符（码点）二分找最长能放下的前缀。
    let rest = Array.from(unit);
    while (rest.length) {
      let lo = 1; let hi = rest.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (block.render(rest.slice(0, mid).join('')).length <= max) lo = mid; else hi = mid - 1;
      }
      cur = rest.slice(0, lo).join(''); emit();
      rest = rest.slice(lo);
    }
  }
  emit();
  return out;
}

// 横线隔开的几件事各发各的，哪怕合起来不超长。
export function renderParts(text: string, format: Format, maxChars: number): string[] {
  const split = bubbles(text);
  // 没有横线就照原文走，markdown 渠道连首尾空白都不动。
  if (split.length === 1 && split[0]?.text === text.trim()) return renderOne(text, format, maxChars);
  return split.flatMap((b) => renderOne(b.text, format, maxChars));
}

function renderOne(text: string, format: Format, maxChars: number): string[] {
  if (format === 'markdown' && text.length <= maxChars) return text.trim() ? [text] : [];
  const blocks = parse(text, format);
  const pieces = blocks.flatMap((b) => {
    const whole = b.render(b.src);
    return whole.length <= maxChars ? [whole] : splitBlock(b, maxChars);
  }).filter(Boolean);
  const parts: string[] = [];
  for (const piece of pieces) {
    const last = parts.length - 1;
    if (last >= 0 && `${parts[last]}\n\n${piece}`.length <= maxChars) parts[last] += `\n\n${piece}`;
    else parts.push(piece);
  }
  return parts;
}
