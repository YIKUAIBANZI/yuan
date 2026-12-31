// 让头像动起来的命令行。用法见 SKILL.md；不带参数跑会印出来。
/* global Buffer, console, process, URL, document, window, Image */
import { execFile, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { resolve as check } from './player.js';

const PLAYER = fileURLToPath(new URL('./player.js', import.meta.url));
const FPS = 20;
const run = promisify(execFile);
const USAGE = `node avatar.mjs look <图>                       看尺寸、底色、有没有裁边，出一张带坐标格的图
node avatar.mjs cut <图> <输出.png> [--holes] [--subject] [--trim]
                                                 抠掉背景；--holes 连头发缝里的一起，--subject 不看颜色直接用系统识别，--trim 剪掉四周空白
node avatar.mjs compare <底图> <变体图>          变体图除了嘴眼有没有走样，给出嘴眼的框
node avatar.mjs build <motion.json> <输出目录> [--clear]   出预览网页、每个动作一张动图、一张抽帧图；--clear 出透明底`;

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' };
function dataUrl(path) {
  const mime = MIME[extname(path).toLowerCase()];
  if (!mime) throw new Error(`${basename(path)}：只认 ${Object.keys(MIME).join(' ')}，别的先转成 png`);
  return `data:${mime};base64,${readFileSync(path).toString('base64')}`;
}
const savePng = (path, url) => writeFileSync(path, Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));

/** 开一个看不见的浏览器画图：优先主人装的 Chrome，只用临时资料，不碰他的登录。 */
async function withPage(work) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch()).catch((e) => {
    throw new Error(`这里开不了浏览器，看图、抠图、出动图都做不了：沙盒开着，或者没装 Chrome。已经出好的预览网页照样能用。\n${e.message.split('\n')[0].slice(0, 200)}`);
  });
  try { return await work(await (await browser.newContext({ viewport: { width: 1000, height: 1000 } })).newPage()); } finally { await browser.close(); }
}

/** 在网页里跑：把图画到画布上，边长最多 max。 */
const PIXELS = `window.pixels = async (src, max = 4096) => {
  const i = new Image(); i.src = src; await i.decode();
  const k = Math.min(1, max / Math.max(i.naturalWidth, i.naturalHeight));
  const c = document.createElement('canvas'); c.width = Math.round(i.naturalWidth * k); c.height = Math.round(i.naturalHeight * k);
  const g = c.getContext('2d', { willReadFrequently: true }); g.imageSmoothingQuality = 'high'; g.drawImage(i, 0, 0, c.width, c.height);
  return { c, g, w: c.width, h: c.height, full: [i.naturalWidth, i.naturalHeight], d: g.getImageData(0, 0, c.width, c.height) };
}`;

async function look(path) {
  const r = await withPage(async (page) => {
    await page.evaluate(PIXELS);
    return page.evaluate(async (src) => {
      const { c, g, w, h, full, d: { data: d } } = await window.pixels(src, 1200);
      let clear = 0; const seen = new Map(); const rim = new Map();
      const touch = { 上: 0, 下: 0, 左: 0, 右: 0 };
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4; const solid = d[i + 3] > 200;
        const key = solid ? `${d[i] >> 4},${d[i + 1] >> 4},${d[i + 2] >> 4}` : '透明';
        if (!solid) clear++; else seen.set(key, (seen.get(key) ?? 0) + 1);
        const edges = [y === 0 && '上', y === h - 1 && '下', x === 0 && '左', x === w - 1 && '右'].filter(Boolean);
        if (edges.length) { rim.set(key, (rim.get(key) ?? 0) + 1); if (solid) for (const e of edges) touch[e]++; }
      }
      const counts = [...seen.values()].sort((a, b) => b - a); const total = w * h - clear;
      let sum = 0; let colors = 0; for (const n of counts) { if (sum >= total * 0.95) break; sum += n; colors++; }
      const [[edge]] = [...rim].sort((a, b) => b[1] - a[1]);
      // 坐标格：标的是原图像素，读眼睛和嘴的框用。
      const k = full[0] / w; const step = [10, 20, 25, 50, 100, 200, 250, 500].find((s) => Math.max(...full) / s <= 16) ?? 1000;
      g.globalCompositeOperation = 'destination-over'; g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.globalCompositeOperation = 'source-over';
      g.font = `${Math.max(11, w / 70)}px sans-serif`; g.lineWidth = 1;
      for (let v = 0; v <= Math.max(...full); v += step) {
        g.strokeStyle = 'rgba(255,0,80,.55)'; g.beginPath(); g.moveTo(v / k, 0); g.lineTo(v / k, h); g.moveTo(0, v / k); g.lineTo(w, v / k); g.stroke();
        g.fillStyle = '#d0004a'; g.fillText(v, v / k + 2, 12); if (v) g.fillText(v, 2, v / k - 2);
      }
      return { full, clear: clear / (w * h), colors, edge, cut: Object.entries(touch).filter(([e, t]) => t > (e === '上' || e === '下' ? w : h) * 0.08).map(([e]) => e), grid: c.toDataURL() };
    }, dataUrl(path));
  });
  // 落在干活的目录里，不往主人放原图的文件夹里添东西。
  const grid = resolve(`${basename(path, extname(path))}-坐标.png`);
  savePng(grid, r.grid);
  const clear = r.clear > 0.03 && r.edge === '透明';
  console.log(`尺寸 ${r.full.join('×')}
背景 ${clear ? '已经是透明的，不用抠' : '没抠过，要放在别的底色上就用 cut 抠'}
裁边 ${!clear ? '有背景，抠完再看' : r.cut.length ? `${r.cut.join('、')}边贴着画面${r.cut.includes('下') ? '；下边会自动钉住' : ''}` : '四边都没贴着'}
颜色 ${r.colors} 种占了 95%，${r.colors <= 14 ? '像简单形象，考虑重画成 SVG' : '像复杂插画，用原图来动'}（只是参考，以你看到的为准）
坐标图 ${grid}`);
}

async function cut(path, out, options) {
  await erase(path, out, options);
  if (!options.trim) return;
  const url = await withPage(async (page) => {
    await page.evaluate(PIXELS);
    return page.evaluate(async (src) => {
      const { c, w, h, d: { data: d } } = await window.pixels(src); let [x0, y0, x1, y1] = [w, h, 0, 0];
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (d[(y * w + x) * 4 + 3] > 40) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
      const t = document.createElement('canvas'); t.width = x1 - x0 + 1; t.height = y1 - y0 + 1; t.getContext('2d').drawImage(c, -x0, -y0); return t.toDataURL();
    }, dataUrl(out));
  });
  savePng(out, url); console.log('四周的空白剪掉了；之后的变体图都照这张来做，尺寸才对得上');
}

async function erase(path, out, { holes, subject }) {
  const r = subject ? { kind: 'busy' } : await withPage(async (page) => {
    await page.evaluate(PIXELS);
    return page.evaluate(async ([src, holes]) => {
      const { c, g, w, h, d: image } = await window.pixels(src); const d = image.data; const size = w * h;
      // 底边常常是被裁的身子，看底色只看另外三边。
      const rim = []; for (let x = 0; x < w; x++) rim.push(x); for (let y = 0; y < h; y++) rim.push(y * w, y * w + w - 1);
      if (rim.filter((i) => d[i * 4 + 3] < 20).length > rim.length * 0.3) return { kind: 'clear' };
      const mid = [0, 1, 2].map((k) => rim.map((i) => d[i * 4 + k]).sort((a, b) => a - b)[rim.length >> 1]);
      const far = (i) => Math.max(...mid.map((m, k) => Math.abs(d[i * 4 + k] - m)));
      const sides = [rim.filter((i) => i < w), rim.filter((i) => i % w === 0), rim.filter((i) => i % w === w - 1)];
      if (sides.some((s) => s.filter((i) => far(i) < 12).length < s.length * 0.7)) return { kind: 'busy' };
      const top = mid.indexOf(Math.max(...mid)); const rest = [0, 1, 2].filter((k) => k !== top);
      const excess = (i) => d[i * 4 + top] - Math.max(d[i * 4 + rest[0]], d[i * 4 + rest[1]]);
      const vivid = mid[top] - Math.max(mid[rest[0]], mid[rest[1]]);
      const out = new Uint8Array(size); const near = (i) => far(i) < 26; let kept = 0;
      const flood = (from, ok) => { const got = [...from]; for (const i of from) out[i] = 1; for (let n = 0; n < got.length; n++) { const i = got[n]; const x = i % w; for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) if (j >= 0 && j < size && !out[j] && ok(j)) { out[j] = 1; got.push(j); } } return got; };
      // 绿幕这种艳色，形象身上不会有，整张一起抠，头发缝里的也抠掉。
      if (vivid > 90) { for (let i = 0; i < size; i++) if (excess(i) > vivid * 0.75) out[i] = 1; }
      else {
        // 白底灰底只从四边往里漫，不然白衣服、眼白会被抠穿。
        for (let x = 0; x < w; x++) rim.push((h - 1) * w + x);
        flood(rim.filter(near), near);
        const seen = out.slice(); const exact = (i) => far(i) < 5;
        for (let i = 0; i < size; i++) if (!out[i] && exact(i)) { const spot = flood([i], exact); if (spot.length > size * 0.0002) { kept++; if (holes) for (const j of spot) seen[j] = 1; } }
        out.set(seen);
      }
      // 贴着背景的一圈是混出来的颜色：算出透明度，再把背景色减掉。
      for (let i = 0; i < size; i++) {
        if (out[i]) { d[i * 4 + 3] = 0; continue; }
        const x = i % w; let edge = false;
        for (let dy = -2; dy <= 2 && !edge; dy++) for (let dx = -2; dx <= 2; dx++) { const j = i + dy * w + dx; if (x + dx >= 0 && x + dx < w && j >= 0 && j < size && out[j]) { edge = true; break; } }
        if (!edge) continue;
        const a = Math.max(0, Math.min(1, vivid > 90 ? 1 - excess(i) / vivid : far(i) / 110));
        if (a < 0.08) { d[i * 4 + 3] = 0; continue; }
        for (let k = 0; k < 3; k++) d[i * 4 + k] = Math.max(0, Math.min(255, (d[i * 4 + k] - mid[k] * (1 - a)) / a));
        if (vivid > 90) d[i * 4 + top] = Math.min(d[i * 4 + top], Math.max(d[i * 4 + rest[0]], d[i * 4 + rest[1]]));
        d[i * 4 + 3] = Math.round(255 * a);
      }
      g.putImageData(image, 0, 0);
      return { kind: 'plain', kept: holes ? 0 : kept, url: c.toDataURL() };
    }, [dataUrl(path), holes]);
  });
  mkdirSync(dirname(resolve(out)), { recursive: true });
  if (r.kind === 'clear') { if (resolve(path) !== resolve(out)) copyFileSync(path, out); console.log('本来就是透明底，照抄了一份'); return; }
  if (r.kind === 'plain') { savePng(out, r.url); console.log(`按纯色底抠好，打开看一眼${r.kept ? `。里面还有 ${r.kept} 块和背景一样的颜色没动：是头发缝、胳膊缝就加 --holes 重抠，是白衣服、眼白就别加` : ''}`); return; }
  const s = process.platform === 'darwin' ? spawnSync('swift', [fileURLToPath(new URL('./cutout.swift', import.meta.url)), path, out], { encoding: 'utf8', timeout: 90_000 }) : { status: 1, stderr: '这台机器没有系统识别' };
  if (s.status !== 0) throw new Error(`背景不是纯色，没抠成：${(s.stderr || s.error?.message || '').trim().slice(0, 300)}\n换一张透明底或纯色底的原图，或者用生图把背景换成纯绿再抠`);
  console.log('按系统识别抠好。头发丝和半透明的地方容易缺，放大看一眼');
}

async function compare(base, variant) {
  const r = await withPage(async (page) => {
    await page.evaluate(PIXELS);
    return page.evaluate(async ([a, b]) => {
      const A = await window.pixels(a, 1200); const B = await window.pixels(b, 1200);
      if (Math.abs(A.full[0] / A.full[1] - B.full[0] / B.full[1]) > 0.01) return { sizes: [A.full, B.full] };
      B.g.canvas.width = A.w; B.g.canvas.height = A.h;
      const i = new Image(); i.src = b; await i.decode(); B.g.drawImage(i, 0, 0, A.w, A.h);
      const p = A.d.data; const q = B.g.getImageData(0, 0, A.w, A.h).data; const { w, h } = A;
      const cell = Math.max(6, Math.round(w / 110)); const cols = Math.ceil(w / cell); const rows = Math.ceil(h / cell);
      const hit = new Float32Array(cols * rows); let body = 0; let all = 0;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const k = (y * w + x) * 4; if (p[k + 3] < 128 && q[k + 3] < 128) continue; body++;
        const d = Math.abs(p[k] - q[k]) + Math.abs(p[k + 1] - q[k + 1]) + Math.abs(p[k + 2] - q[k + 2]) + Math.abs(p[k + 3] - q[k + 3]);
        if (d > 90) { hit[Math.floor(y / cell) * cols + Math.floor(x / cell)]++; all++; }
      }
      // 变得密的格子连成块，最大的几块就是真改过的地方，散的是走样。
      const on = [...hit].map((n) => n > cell * cell * 0.12); const seen = new Set(); const blobs = [];
      for (let s = 0; s < on.length; s++) {
        if (!on[s] || seen.has(s)) continue;
        const todo = [s]; seen.add(s); const b_ = { x0: cols, y0: rows, x1: 0, y1: 0, n: 0 };
        while (todo.length) {
          const c = todo.pop(); const x = c % cols; const y = Math.floor(c / cols);
          b_.x0 = Math.min(b_.x0, x); b_.y0 = Math.min(b_.y0, y); b_.x1 = Math.max(b_.x1, x); b_.y1 = Math.max(b_.y1, y); b_.n += hit[c];
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = x + dx; const Y = y + dy; const j = Y * cols + X; if (X >= 0 && X < cols && Y >= 0 && Y < rows && on[j] && !seen.has(j)) { seen.add(j); todo.push(j); } }
        }
        blobs.push(b_);
      }
      const k = (cell * A.full[0]) / w;
      const top = blobs.sort((m, n) => n.n - m.n).slice(0, 3).filter((m) => m.n > blobs[0].n * 0.15);
      return { changed: all / body, outside: (all - top.reduce((s, m) => s + m.n, 0)) / body, boxes: top.map((m) => [m.x0 * k, m.y0 * k, (m.x1 - m.x0 + 1) * k, (m.y1 - m.y0 + 1) * k].map(Math.round)) };
    }, [dataUrl(base), dataUrl(variant)]);
  });
  if (r.sizes) throw new Error(`两张图比例不一样（${r.sizes.map((s) => s.join('×')).join(' 和 ')}），对不齐，这张变体不能用`);
  if (!r.boxes.length) throw new Error('两张图几乎一样，看不出改了哪');
  console.log(`改动集中在 ${r.boxes.map((b) => `[${b.join(', ')}]`).join(' ')}（原图像素：左、上、宽、高）
别处走样 ${(r.outside * 100).toFixed(2)}%：${r.outside < 0.01 ? '一致，能用' : r.outside < 0.05 ? '有点走样；只取框里的嘴眼，仍能用，放大看框边上' : '身体也变了，重出这张'}`);
}

/** 一串同尺寸的 PNG 拼成会动的 PNG：颜色全、能透明，不靠 ffmpeg。 */
export function animatedPng(frames, ms) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]); const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4); return out;
  };
  const read = (png) => { const got = []; for (let at = 8; at < png.length;) { const n = png.readUInt32BE(at); got.push([png.toString('latin1', at + 4, at + 8), png.subarray(at + 8, at + 8 + n)]); at += n + 12; } return got; };
  const header = read(frames[0])[0][1]; const control = Buffer.alloc(8); control.writeUInt32BE(frames.length);
  let seq = 0;
  const parts = frames.flatMap((png, i) => {
    const f = Buffer.alloc(26); f.writeUInt32BE(seq++, 0); header.copy(f, 4, 0, 8); f.writeUInt16BE(ms, 20); f.writeUInt16BE(1000, 22);
    const data = Buffer.concat(read(png).filter(([t]) => t === 'IDAT').map(([, d]) => d));
    if (i === 0) return [chunk('fcTL', f), chunk('IDAT', data)];
    const n = Buffer.alloc(4); n.writeUInt32BE(seq++); return [chunk('fcTL', f), chunk('fdAT', Buffer.concat([n, data]))];
  });
  return Buffer.concat([frames[0].subarray(0, 8), chunk('IHDR', header), chunk('acTL', control), ...parts, chunk('IEND', Buffer.alloc(0))]);
}

const SAY = { always: '一直在动', hover: '鼠标移上去', poke: '点一下', manual: '代码里叫它' };
const saying = (w) => SAY[w] ?? w.replace(/^poke x(\d)$/, '连点 $1 下').replace(/^every (.+)-(.+)s$/, '每 $1–$2 秒自己来').replace(/^state (.+)$/, '状态是 $1 时');
const escape = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** 单个网页，图和代码都在里面，双击就能开。 */
export function previewHtml(spec, player = readFileSync(PLAYER, 'utf8')) {
  const { actions, triggers } = check(spec);
  const data = JSON.stringify(spec).replaceAll('<', '\\u003c');
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(spec.name ?? '头像')}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-content:center;justify-items:center;gap:24px;background:${escape(spec.background ?? '#fff')};font:14px system-ui}#stage{width:min(80vw,60vh,420px)}nav{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;max-width:640px}button{font:inherit;border:0;border-radius:99px;padding:8px 14px;background:#0000000d;cursor:pointer}small{opacity:.55;margin-left:6px}</style>
<div id="stage"></div><nav>${Object.keys(actions).filter((n) => triggers[n] !== 'always').map((n) => `<button data-play="${escape(n)}">${escape(actions[n].label ?? n)}<small>${escape(saying(triggers[n]))}</small></button>`).join('')}</nav>
<script type="module">
${player}
const avatar = window.avatar = await mount(document.getElementById('stage'), ${data}, { live: !location.hash.includes('still') });
for (const b of document.querySelectorAll('[data-play]')) b.onclick = () => avatar.play(b.dataset.play);
</script></html>`;
}

/** motion.json 里的图和 SVG 都换成内容本身。 */
export function readMotion(path) {
  const spec = JSON.parse(readFileSync(path, 'utf8')); const from = (p) => resolve(dirname(path), p);
  const files = []; const inline = (p) => { if (!existsSync(from(p))) throw new Error(`motion.json 里写的 ${p} 不在旁边`); files.push(p); return dataUrl(from(p)); };
  if (spec.svg) { files.push(spec.svg); spec.svg = readFileSync(from(spec.svg), 'utf8'); }
  if (spec.image) {
    const i = spec.image;
    for (const k of ['base', 'eyesClosed']) if (i[k]) i[k] = inline(i[k]);
    if (i.mouthOpen) i.mouthOpen = [i.mouthOpen].flat().map(inline);
    if (i.poses) i.poses = Object.fromEntries(Object.entries(i.poses).map(([n, p]) => [n, inline(p)]));
  }
  const notes = []; const { actions } = check(spec); const uses = (part) => Object.entries(actions).filter(([, a]) => Object.keys(a.move).some((k) => k.split('.')[0].startsWith(part))).map(([n]) => n);
  const drawn = new Set([...(spec.svg ?? '').matchAll(/data-(?:face|part)="([^"]+)"/g)].flatMap((m) => m[1].split(' ')));
  if (spec.image && !spec.image.eyes && uses('eye').length && !drawn.has('eyes')) notes.push(`${uses('eye').join('、')} 要动眼睛，可 image.eyes 没写框，眼睛不会动`);
  if (spec.image?.eyes && !spec.image.eyesClosed && !drawn.has('wink')) for (const [n, a] of Object.entries(actions)) if (a.face === 'wink' || a.move['eyes.open']?.length > 4) notes.push(`${n} 要闭着眼停一会儿，没有闭眼图只能半眯`);
  if (spec.image && !spec.image.mouthOpen && uses('mouth').length && !drawn.has('mouth')) notes.push(`${uses('mouth').join('、')} 要张嘴，可没有张嘴图，嘴不会动`);
  for (const [n, a] of Object.entries(actions)) for (const f of [a.face ?? []].flat(2).filter((v) => typeof v === 'string')) if (!drawn.has(f) && !spec.image?.poses?.[f] && !(f === 'wink' && spec.image?.eyes)) notes.push(`${n} 要换成「${f}」这张脸，画里没有，只会动身子`);
  return { spec, files, notes };
}

async function build(path, out, { clear }) {
  const { spec, files, notes } = readMotion(path);
  mkdirSync(out, { recursive: true });
  const { actions, triggers } = check(spec); const name = spec.name ?? '头像';
  const html = join(out, `${name}.html`);
  writeFileSync(html, previewHtml(spec));
  console.log(`预览网页 ${html}`);
  // 源文件一起带走：换个项目 import player.js 就能用。
  const source = join(out, '源文件'); mkdirSync(source, { recursive: true });
  for (const f of ['motion.json', ...files]) { const to = join(source, f); mkdirSync(dirname(to), { recursive: true }); copyFileSync(f === 'motion.json' ? path : resolve(dirname(path), f), to); }
  copyFileSync(PLAYER, join(source, 'player.js'));

  const always = Object.keys(actions).filter((n) => triggers[n] === 'always');
  const period = Math.max(0, ...always.map((n) => actions[n].ms));
  const gif = !clear && spawnSync('ffmpeg', ['-version']).status === 0;
  const tmp = mkdtempSync(join(tmpdir(), 'avatar-')); const size = spec.size ?? 480; const bad = [];
  try {
    await withPage(async (first) => {
      // size 是长边：竖图按宽算的话，一张动图能到七八兆。
      const ratio = spec.image ? await first.evaluate(async (src) => { const i = new Image(); i.src = src; await i.decode(); return i.naturalWidth / i.naturalHeight; }, spec.image.base) : 1;
      const width = Math.round(size * Math.min(1, ratio));
      const open = async (page) => {
        const broken = []; page.on('pageerror', (e) => broken.push(e.message));
        await page.setContent(previewHtml(spec).replace("!location.hash.includes('still')", 'false'));
        await page.addStyleTag({ content: `body{display:block;min-height:0;${clear ? 'background:transparent!important' : ''}}nav{display:none}#stage{width:${width}px}` });
        await page.waitForFunction(() => window.avatar, null, { timeout: 20_000 }).catch(() => { throw new Error(`画不出来：${broken[0] ?? '等了 20 秒没有画面'}`); });
        return page.locator('#stage > div').boundingBox();
      };
      const film = async (page, box, n) => {
        const loop = triggers[n] === 'always'; const held = triggers[n].startsWith('state ');
        // 点一下才演的，前后留一口气；整段凑成呼吸的整数倍，循环起来接得上。
        const lead = loop || held ? 0 : 400; const need = held ? actions[n].ms : lead + actions[n].ms + 500;
        const total = loop ? actions[n].ms : period ? Math.ceil(need / period) * period : need;
        const count = Math.round(total * FPS / 1000); const shots = [];
        for (let i = 0; i < count; i++) {
          const t = i * total / count;
          await page.evaluate((l) => window.avatar.still(l), [...always.filter((a) => a !== n).map((a) => ({ name: a, t, loop: true })), ...(t >= lead ? [{ name: n, t: t - lead, loop: loop || held }] : [])]);
          shots.push(await page.screenshot({ clip: box, omitBackground: clear }));
        }
        const label = actions[n].label ?? (loop ? '平时' : n); const file = join(out, `${name}-${label}.${gif ? 'gif' : 'png'}`);
        if (gif) {
          const dir = mkdtempSync(join(tmp, 'f-')); shots.forEach((s, i) => writeFileSync(join(dir, `${String(i).padStart(4, '0')}.png`), s));
          await run('ffmpeg', ['-v', 'error', '-y', '-framerate', String(FPS), '-i', join(dir, '%04d.png'), '-vf', 'split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle', '-loop', '0', file]);
        } else writeFileSync(file, animatedPng(shots, 1000 / FPS));
        const from = Math.round(lead * FPS / 1000); const span = Math.min(count - from, Math.round(actions[n].ms * FPS / 1000));
        const still = shots.every((s) => s.equals(shots[0]));
        return { n, still, file, seconds: total / 1000, label: `${label} · ${saying(triggers[n])}`, shots: Array.from({ length: 8 }, (_, i) => shots[from + Math.floor(i * span / 8)].toString('base64')) };
      };
      const names = Object.keys(actions); const todo = [...names]; const strips = [];
      const crew = async (page) => { const box = await open(page); for (let n = todo.shift(); n; n = todo.shift()) strips.push(await film(page, box, n)); };
      await Promise.all([first, ...await Promise.all(names.slice(1, 3).map(() => first.context().newPage()))].map(crew));
      strips.sort((a, b) => names.indexOf(a.n) - names.indexOf(b.n));
      const { sheet, over } = await first.evaluate(async (rows) => {
        const pic = async (s) => { const i = new Image(); i.src = `data:image/png;base64,${s}`; await i.decode(); return i; };
        const top = await pic(rows[0].shots[0]); const w = 240; const h = Math.round(w * top.height / top.width);
        const c = document.createElement('canvas'); c.width = w * 8; c.height = rows.length * (h + 24); const g = c.getContext('2d', { willReadFrequently: true }); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
        g.font = '15px system-ui'; g.imageSmoothingQuality = 'high'; const over = [];
        for (const [r, row] of rows.entries()) {
          const y = r * (h + 24) + 24; g.fillStyle = '#333'; g.fillText(row.label, 8, y - 7);
          for (const [i, s] of row.shots.entries()) {
            g.drawImage(await pic(s), i * w, y, w, h);
            // 上、左、右三条边上本来是空的；有东西就是动出画面被切了。
            const edge = [[i * w, y, w, 1], [i * w, y, 1, h * 0.8], [i * w + w - 1, y, 1, h * 0.8]].some((b) => { const d = g.getImageData(...b).data; let n = 0; for (let k = 0; k < d.length; k += 4) if (Math.abs(d[k] - d[0]) + Math.abs(d[k + 1] - d[1]) + Math.abs(d[k + 2] - d[2]) > 60) n++; return n > 3; });
            if (edge && !over.includes(row.n)) over.push(row.n);
          }
        }
        return { sheet: c.toDataURL(), over };
      }, strips);
      for (const s of strips) { if (s.still) bad.push(s.n); console.log(`动图 ${s.file}（${s.seconds.toFixed(1)} 秒）${s.still ? ' ← 一点没动' : ''}`); }
      for (const n of over) notes.push(`${n} 动到画面边上被切了：调小幅度，SVG 把 viewBox 放大，图片把 pad 调大`);
      savePng(join(out, '抽帧.png'), sheet);
      console.log(`抽帧图 ${join(out, '抽帧.png')}（每个动作 8 张，自己看过再交）`);
    });
  } finally { rmSync(tmp, { recursive: true }); }
  if (!gif && !clear) console.log('这台机器没有 ffmpeg，动图出成了会动的 png');
  for (const n of notes) console.log(`注意：${n}`);
  if (bad.length) throw new Error(`${bad.join('、')} 一点没动，检查部件名和画里的 data-part 对不对得上`);
}

// 沙盒里系统的临时目录写不进去，浏览器和抽帧都要用它，换到当前目录下。
function ownTmp() {
  try { rmSync(mkdtempSync(join(tmpdir(), 'avatar-')), { recursive: true }); } catch {
    const dir = mkdtempSync(join(process.cwd(), '.avatar-tmp-')); process.env.TMPDIR = dir;
    process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  }
}

const main = async ([command, ...rest]) => {
  ownTmp();
  const files = rest.filter((a) => !a.startsWith('--'));
  if (command === 'look' && files.length === 1) return look(files[0]);
  if (command === 'cut' && files.length === 2) return cut(files[0], files[1], { holes: rest.includes('--holes'), subject: rest.includes('--subject'), trim: rest.includes('--trim') });
  if (command === 'compare' && files.length === 2) return compare(files[0], files[1]);
  if (command === 'build' && files.length === 2) return build(resolve(files[0]), resolve(files[1]), { clear: rest.includes('--clear') });
  console.log(USAGE); process.exitCode = command ? 1 : 0;
};
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
