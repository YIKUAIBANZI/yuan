/* global window, document, location, Image, Path2D, URL, setTimeout, clearTimeout, addEventListener */
// 元在网页里的光标，外面一圈慢慢明暗的光，主人扫一眼就找得到。样子和 cursor.swift 一致。
// 元自己那台浏览器里跟着页面内的鼠标事件画；主人的 Chrome 里他自己的鼠标也在动，不能跟，由 chrome/hand.ts 说走到哪儿（先放好 yuanCursor），
// 正在用的那页标签图标上也打个标记。
// 放在关着的影子树里、标成装饰：页面脚本和元读到的界面里都没有它，也点不着。
(() => {
  if (window.top !== window) return;
  // 光用 tokens.css 的 --brand，箭头用深一档的 --brand-ink，才不糊在自己的光里。
  const ARROW = 'M0 0V25L6.4 18.8L18.1 18.1Z', INK = '#5158D6', BRAND = '#7C83FD';
  let host, spot, ring, idle;
  const make = () => {
    host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    // 只用 style.cssText：写 style 属性会被管得严的页面（CSP）拦下。
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
    spot = document.createElement('div');
    spot.style.cssText = 'position:absolute;left:0;top:0;opacity:0;transition:transform .28s cubic-bezier(.2,.8,.2,1),opacity .18s';
    const glow = document.createElement('div');
    glow.style.cssText = 'position:absolute;left:-37px;top:-34px;width:90px;height:90px;border-radius:50%;background:radial-gradient(closest-side,rgba(124,131,253,.6),rgba(124,131,253,.28) 45%,rgba(124,131,253,0))';
    glow.animate([{ opacity: 0.65, transform: 'scale(.82)' }, { opacity: 1, transform: 'scale(1.08)' }], { duration: 1300, direction: 'alternate', iterations: Infinity, easing: 'ease-in-out' });
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.style.cssText = 'position:absolute;left:0;top:0;width:60px;height:60px;overflow:visible';
    const add = (tag, attrs) => { const e = document.createElementNS(svg.namespaceURI, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); svg.append(e); return e; };
    ring = add('circle', { r: 15, fill: BRAND, 'fill-opacity': 0.22, stroke: BRAND, 'stroke-width': 1.5, opacity: 0 });
    add('path', { d: ARROW, fill: INK, stroke: '#fff', 'stroke-width': 2.2, 'stroke-linejoin': 'round' }).style.filter = 'drop-shadow(0 1.5px 2px rgba(0,0,0,.28))';
    spot.append(glow, svg);
    host.attachShadow({ mode: 'closed' }).append(spot);
  };
  const move = (x, y) => {
    if (!host) make();
    if (!host.isConnected) document.documentElement.append(host);
    spot.style.transform = `translate(${x}px,${y}px)`;
    spot.style.opacity = 1;
  };
  // 等光标滑到了再亮那一圈。
  const press = () => ring.animate([{ opacity: 0.9, transform: 'scale(.3)' }, { opacity: 0, transform: 'scale(1.1)' }], { duration: 420, delay: 240, easing: 'ease-out' });

  const hand = globalThis.yuanCursor;
  if (!hand) {
    const show = (e) => { move(e.clientX, e.clientY); clearTimeout(idle); idle = setTimeout(() => { spot.style.opacity = 0; }, 20000); };
    addEventListener('mousemove', show, { capture: true, passive: true });
    addEventListener('mousedown', (e) => { show(e); press(); }, { capture: true, passive: true });
    return;
  }

  // 标签页图标：原来的淡一点垫在下面，上面压元的光标。页面自己的图标先摘下（改 rel），用完装回去。
  let icon, site, on = false;
  const taken = new Map();
  const draw = (src, done) => {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const g = c.getContext('2d');
    const top = () => {
      g.globalAlpha = 1; g.translate(14, 7); g.scale(2, 2);
      const p = new Path2D(ARROW);
      g.lineJoin = 'round'; g.lineWidth = 4; g.strokeStyle = '#fff'; g.stroke(p); g.fillStyle = INK; g.fill(p);
      done(c.toDataURL());
    };
    const img = new Image();
    // 别的网站上的图标不让读，画上去整张就导不出来：那种只留光标。
    img.crossOrigin = 'anonymous';
    img.onload = () => { g.globalAlpha = 0.5; g.drawImage(img, 0, 0, 64, 64); top(); };
    img.onerror = () => { g.fillStyle = 'rgba(124,131,253,.25)'; g.arc(32, 32, 32, 0, 7); g.fill(); top(); };
    img.src = src;
  };
  const tag = () => {
    if (!document.head) return;
    // 页面中途换图标的（未读数那种）也在这里接住。
    const links = [...document.querySelectorAll('link[rel~="icon" i]')].filter((l) => l !== icon);
    if (icon?.isConnected && !links.length) return;
    for (const l of links) { taken.set(l, l.rel); l.rel = 'yuan-kept'; }
    site = links.at(-1)?.href || site || new URL('/favicon.ico', location.href).href;
    icon ??= Object.assign(document.createElement('link'), { rel: 'icon' });
    draw(site, (png) => { if (on) { icon.href = png; document.head.append(icon); } });
  };
  const off = () => {
    clearTimeout(idle);
    if (!on) return;
    on = false;
    host.remove();
    icon?.remove();
    for (const [l, rel] of taken) l.rel = rel;
    taken.clear();
    icon = undefined;
  };
  Object.assign(hand, {
    // 主人在 Chrome 里点了「取消」，或 core 停了，就没人来说「放手了」：几秒没有动静自己收拾干净。
    stay: (x = window.innerWidth / 2, y = window.innerHeight / 2) => { on = true; tag(); move(x, y); clearTimeout(idle); idle = setTimeout(off, 7000); },
    press: (x, y) => { hand.stay(x, y); press(); },
    off,
  });
})();
