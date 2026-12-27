import type { ChannelCaps } from '@yuan/shared';
import { bubbles } from '@yuan/shared/bubbles';

type Format = ChannelCaps['format'];
type Block = { render: (src: string) => string; units: (src: string) => string[]; src: string };

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// 元写的 Markdown 只用到这几样：标题、列表、粗体、斜体、行内代码、代码块、链接。
function inline(text: string, format: Format): string {
  const stash: string[] = [];
  const keep = (s: string) => `\uE000${stash.push(s) - 1}\uE000`;
  const bold = (s: string) => (format === 'html' ? `<b>${s}</b>` : format === 'whatsapp' ? `*${s}*` : s);
  const italic = (s: string) => (format === 'html' ? `<i>${s}</i>` : format === 'whatsapp' ? `_${s}_` : s);
  const run = (input: string): string => {
    let s = input.replace(/`([^`\n]+)`/g, (_, c: string) =>
      keep(format === 'html' ? `<code>${esc(c)}</code>` : format === 'whatsapp' ? `\`${c}\`` : c));
    if (format === 'html') s = esc(s);
    s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_, t: string, u: string) =>
      keep(format === 'html' ? `<a href="${u.replace(/"/g, '&quot;')}">${run(t)}</a>` : format === 'whatsapp' ? `${run(t)} (${u})` : `${run(t)} ${u}`));
    s = s.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*|__(?=\S)(.+?)(?<=\S)__/g, (_, a: string | undefined, b: string | undefined) => keep(bold(run(a ?? b ?? ''))));
    s = s.replace(/(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/g, (_, a: string) => keep(italic(run(a))));
    s = s.replace(/(?<!\w)_(?=[^\s_])(.+?)(?<=[^\s_])_(?!\w)/g, (_, a: string) => keep(italic(run(a))));
    return s;
  };
  let out = run(text);
  while (out.includes('\uE000')) out = out.replace(/\uE000(\d+)\uE000/g, (_, i: string) => stash[Number(i)] ?? '');
  return out;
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
  if (format === 'html') return `<pre><code${lang ? ` class="language-${lang}"` : ''}>${esc(text)}</code></pre>`;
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
