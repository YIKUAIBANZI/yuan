// 网页产出的预览：把那一页连同它旁边的样式、脚本、图片、数据一起给，看板放进沙盒里跑。
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, sep } from 'node:path';
import type { Hono } from 'hono';
import { sendFile } from './send-file.ts';

const HTML = ['.html', '.htm'];
// 只给网页会用到的这些；同一个文件夹里别的东西，页面里的脚本读不到。
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm',
  '.json': 'application/json', '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav',
};

// 沙盒里一碰 localStorage 就抛错，记主题、记语言的页面会整个停在那一行：给一份只在内存里的。
const STORE_SCRIPT = `<script>for(const k of ['localStorage','sessionStorage']){try{window[k]}catch{const m=new Map();Object.defineProperty(window,k,{value:{getItem:n=>m.get(String(n))??null,setItem:(n,v)=>{m.set(String(n),String(v))},removeItem:n=>{m.delete(String(n))},clear:()=>m.clear(),key:i=>[...m.keys()][i]??null,get length(){return m.size}}})}}</script>`;
// 看板摸不到沙盒里的选区，只能让它自己报上来；「加到对话」后看板再让它清掉选区。
// 焦点在网页里时按键到不了看板，Esc 也由它报上来，放大着才缩得回去。
const PICK_SCRIPT = `<script>(()=>{const post=()=>{const s=getSelection(),t=s&&!s.isCollapsed?s.toString().trim():'';if(!t){parent.postMessage({yuanPick:null},'*');return}const g=s.getRangeAt(0),all=g.getClientRects(),box=g.getBoundingClientRect(),b=all[all.length-1]||box;parent.postMessage({yuanPick:{text:t,x:b.right,below:b.bottom,above:box.top}},'*')};addEventListener('pointerup',post);addEventListener('keyup',post);addEventListener('scroll',()=>{if(!getSelection().isCollapsed)post()},true);document.addEventListener('selectionchange',()=>{if(getSelection().isCollapsed)post()});addEventListener('message',e=>{if(e.source===parent&&e.data==='yuan-clear')getSelection().removeAllRanges()});addEventListener('keydown',e=>{if(e.key==='Escape')parent.postMessage({yuanEsc:true},'*')})})()</script>`;

const secret = randomBytes(32);
const base = (id: string) => `/pages/${encodeURIComponent(id)}/${createHmac('sha256', secret).update(id).digest('hex')}/`;

/** 预览这份网页的地址；不是网页就没有。 */
export const pageUrl = (id: string, path: string): string | undefined =>
  HTML.includes(extname(path).toLowerCase()) ? base(id) + encodeURIComponent(basename(path)) : undefined;

// 打包出来的站常写「/assets/x」，指的是站的根，不是看板的根。
const rooted = (html: string, root: string) => html.replace(/(\s(?:src|href)\s*=\s*["'])\/(?!\/)/gi, (_, head: string) => head + root);
// 塞在 doctype 后面：塞在它前面，整页会掉进怪异模式。
const withStore = (html: string) => { const at = /^\s*<!doctype[^>]*>/i.exec(html)?.[0].length ?? 0; return html.slice(0, at) + STORE_SCRIPT + html.slice(at); };

export function mountWebPage(app: Hono, pathOf: (id: string) => string | undefined): void {
  // 沙盒里的页面算外人，取旁边的文件时带不了看板的会话：这里不查会话，只认地址里的签名，签名只有看板问得到。
  app.get('/pages/:id/:key/*', (c) => {
    const id = c.req.param('id');
    const root = base(id);
    const path = pathOf(id);
    const url = new URL(c.req.url).pathname;
    if (!url.startsWith(root) || !path || !existsSync(path)) return c.text('没有这个文件', 404);
    const rest = decodeURIComponent(url.slice(root.length));
    const dir = realpathSync(dirname(path));
    let file = join(dir, rest);
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    const type = MIME[extname(file).toLowerCase()];
    if (!type || rest.split(/[\\/]/).some(part => part.startsWith('.')) || !existsSync(file) || !realpathSync(file).startsWith(dir + sep)) return c.text('没有这个文件', 404);
    c.header('Content-Type', type);
    c.header('Content-Security-Policy', 'sandbox allow-scripts');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Cache-Control', 'no-cache');
    // 模块脚本、字体、fetch 都按跨域算，来源是 null。
    c.header('Access-Control-Allow-Origin', '*');
    if (!HTML.includes(extname(file).toLowerCase())) return sendFile(c, file);
    return c.body(withStore(rooted(readFileSync(file, 'utf8'), root)) + PICK_SCRIPT);
  });
}
