// 网页登录跳回来的那一页：这家的图标、连上了没有。logo 是能直接放进 src 的 data: 地址。
import { html, raw } from 'hono/html';

// 这一页开在主人的浏览器里，不带看板的样式表；颜色照 apps/web/src/styles/tokens.css 里的抄。
const STYLE = `:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:light-dark(#F3F1F7,#17161C);color:light-dark(#2B2733,#EFEDF5);font:14px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{box-sizing:border-box;width:min(360px,calc(100vw - 48px));padding:36px 32px 32px;border-radius:20px;background:light-dark(#FFF,#24222C);text-align:center;animation:up .32s cubic-bezier(.2,.8,.2,1)}
.mark{position:relative;width:64px;height:64px;margin:0 auto 20px}
.logo{box-sizing:border-box;width:64px;height:64px;padding:12px;border-radius:16px;background:#FFF;object-fit:contain;box-shadow:0 1px 3px rgba(43,39,51,.12)}
.logo[data-fill]{padding:0;object-fit:cover}
.state{width:28px;height:28px;display:grid;place-items:center;border-radius:50%;background:#2F9E6E}
.state[data-bad]{background:#C2570C}
.logo+.state{position:absolute;right:-8px;bottom:-8px;box-shadow:0 0 0 3px light-dark(#FFF,#24222C)}
.state:only-child{width:64px;height:64px}
.state svg{width:58%;height:58%;fill:none;stroke:#FFF;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
h1{margin:0;font-size:18px;font-weight:600;line-height:1.35}
p{margin:6px 0 0;color:light-dark(#65606F,#A7A2B4);overflow-wrap:anywhere}
@keyframes up{from{opacity:0;transform:translateY(8px) scale(.98)}}
@media (prefers-reduced-motion:reduce){main{animation:none}}`;
// 看清楚连上了再自己关；从元.app 打开的那种关不掉，就停在这一页。
const LINGER_MS = 1200;
const TICK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 12.5l4.2 4.2 8.8-9.4"/></svg>';
const BANG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6v7.5M12 17.6v.1"/></svg>';

export function callbackPage({ name, logo, why }: { name: string; logo?: string; why?: string }) {
  // html 模板会转义插进去的文字：why 可能是外部给的。
  return html`<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name || '元'}</title><style>${raw(STYLE)}</style></head>
<body><main><div class="mark">${logo ? html`<img class="logo" src="${logo}" alt="" ${logo.startsWith('data:image/svg') ? '' : raw('data-fill')}>` : ''}<span class="state" ${why ? raw('data-bad') : ''}>${raw(why ? BANG : TICK)}</span></div>
${why ? html`<h1>${name ? `${name} 连接失败` : '连接失败'}</h1><p>${why}</p>` : html`<h1>${name} 已连接</h1><p>可以关闭此页面，回到元</p>`}</main>${why ? '' : html`<script>setTimeout(() => window.close(), ${LINGER_MS})</script>`}</body></html>`;
}
