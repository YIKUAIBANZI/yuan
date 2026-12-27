// 探针注入看板的量测：对齐、左栏右栏大卡开合的逐帧位置和帧间隔、发一句话量流式出字。结果发给 Probe.swift 落成 result.json。
/* global window, document, performance, requestAnimationFrame, getComputedStyle, Event, CustomEvent, setTimeout, CSS, navigator, matchMedia, innerWidth, innerHeight, devicePixelRatio, MessageChannel, HTMLTextAreaElement, HTMLInputElement */
(async () => {
  const out = { ua: navigator.userAgent, at: new Date().toISOString() };
  const post = async () => window.webkit.messageHandlers.probe.postMessage(JSON.stringify(out));
  const snap = async name => { window.webkit.messageHandlers.probe.postMessage('snap:' + name); await new Promise(r => setTimeout(r, 700)); };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const until = async (fn, ms = 15000) => { const t = performance.now(); while (performance.now() - t < ms) { const v = fn(); if (v) return v; await wait(50); } return null; };
  const q = s => document.querySelector(s);
  const btn = label => [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === label);
  const ch = new MessageChannel(); let onPing = null; ch.port1.onmessage = () => { if (onPing) onPing(); };
  const spin = (ms, each) => new Promise(done => { const t0 = performance.now(); let prev = t0; let worst = 0; onPing = () => { const now = performance.now(); worst = Math.max(worst, now - prev); prev = now; if (each) each(now - t0); if (now - t0 >= ms) { onPing = null; done(Math.round(worst)); } else ch.port2.postMessage(0); }; ch.port2.postMessage(0); });
  const frames = document.hidden
    ? (n, read) => new Promise(done => { const xs = []; let last = -100; spin(n * 16, t => { if (t - last >= 16) { last = t; xs.push(read()); } }).then(worst => done({ xs, gaps: [worst], timer: true })); })
    : (n, read) => new Promise(done => { const xs = [], ts = []; let prev = performance.now(); const tick = t => { xs.push(read()); ts.push(Math.round((t - prev) * 10) / 10); prev = t; if (xs.length < n) requestAnimationFrame(tick); else done({ xs, gaps: ts.slice(1) }); }; requestAnimationFrame(tick); });
  const sum = r => ({ distinct: new Set(r.xs).size, first: r.xs.slice(0, 10), last: r.xs.at(-1), worst: Math.max(...r.gaps), over20: r.gaps.filter(g => g > 20).length, n: r.gaps.length });
  const step = async (name, fn) => { try { out[name] = await fn(); } catch (e) { out[name] = { error: String(e) }; } await post(); };
  await until(() => q('.composer textarea') && btn('设置'));
  await wait(3000);
  const chat = q('.board-chat'); const col = q('.chat-column'); const board = q('.board');
  await step('env', () => ({ vibrant: document.documentElement.hasAttribute('data-mac-vibrant'), dpr: devicePixelRatio, w: innerWidth, h: innerHeight, hidden: document.hidden, gutterSupport: CSS.supports('scrollbar-gutter: stable both-edges'), registerProperty: typeof CSS.registerProperty, side: board.dataset.side, ws: board.dataset.workspace, sideGap: getComputedStyle(board).getPropertyValue('--side-gap'), reduced: matchMedia('(prefers-reduced-motion: reduce)').matches }));
  await step('align', () => { const log = q('.chat-log'); const r = e => e ? e.getBoundingClientRect() : null; const yuan = r([...document.querySelectorAll('.msg-yuan')].at(-1)); const banz = r([...document.querySelectorAll('.msg-banz')].at(-1)); const c = r(q('form.composer')); return { offset: log.offsetWidth, client: log.clientWidth, gutterVar: log.style.getPropertyValue('--chat-gutter'), scrolls: log.scrollHeight > log.clientHeight, yuanLeft: yuan && yuan.left, banzRight: banz && banz.right, composer: c && [c.left, c.right] }; });
  await snap('01-主界面');
  await step('sideCollapse', async () => { btn('收起侧边栏').click(); return sum(await frames(45, () => Math.round(col.getBoundingClientRect().left))); });
  await wait(500);
  await step('searchFromCollapsed', async () => { window.dispatchEvent(new CustomEvent('yuan:command', { detail: 'search' })); const r = await frames(45, () => Math.round(col.getBoundingClientRect().left)); const a = document.activeElement; return { active: a && (a.id || a.tagName), side: board.dataset.side, ...sum(r) }; });
  await step('searchType', async () => { const i = q('#side-search'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, '调研'); i.dispatchEvent(new Event('input', { bubbles: true })); await wait(400); const hits = document.querySelectorAll('[role=option]').length; const act = q('[role=option][data-active]'); set.call(i, ''); i.dispatchEvent(new Event('input', { bubbles: true })); await wait(200); return { hits, active: act && act.textContent }; });
  await snap('02-搜索后');
  await step('wsClose', async () => { const b = btn('收起右栏'); if (!b) return { skipped: board.dataset.workspace }; b.click(); return sum(await frames(45, () => Math.round(chat.getBoundingClientRect().right))); });
  await wait(500);
  await step('wsOpen', async () => { const b = q('.chat-head button.head-toggle[aria-label="任务"]'); b.click(); return sum(await frames(45, () => Math.round(chat.getBoundingClientRect().right))); });
  await wait(500);
  await step('sheetOpen', async () => { btn('设置').click(); const r = await frames(30, () => { const d = q('#settings'); return d ? Math.round(getComputedStyle(d).opacity * 100) : -1; }); return sum(r); });
  await wait(500);
  await snap('03-设置');
  await step('sheetClose', async () => { const d = q('#settings'); const x = d.querySelector('button[aria-label="关闭"]'); x.click(); await Promise.resolve(); const r = await frames(30, () => `${d.open ? 1 : 0}${d.hasAttribute('data-closing') ? 1 : 0}${d.childElementCount > 0 ? 1 : 0}${Math.round(getComputedStyle(d).opacity * 10)}`); await wait(400); return { seq: r.xs.filter((v, i, a) => v !== a[i - 1]), worst: Math.max(...r.gaps), end: { open: d.open, closing: d.hasAttribute('data-closing') } }; });
  await wait(500);
  await step('stream', async () => {
    const t = q('.composer textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, '来一段长文'); t.dispatchEvent(new Event('input', { bubbles: true })); await wait(200);
    const go = q('.composer .bar-go'); const label0 = go && go.getAttribute('aria-label'); go.click();
    const labels = []; for (let i = 0; i < 12; i++) { await wait(16); const g = q('.composer .bar-go'); labels.push((g === go ? '=' : '≠') + (g ? g.getAttribute('aria-label') : (q('.composer button[aria-label="语音输入"]') ? '话筒' : '无'))); }
    if (!await until(() => q('[aria-label="流式回复"]'), 30000)) return { label0, labels, error: '没等到流式回复' };
    const gaps = []; let on = true; let prev = performance.now();
    if (document.hidden) { onPing = () => { const now = performance.now(); gaps.push(now - prev); prev = now; if (on) ch.port2.postMessage(0); }; ch.port2.postMessage(0); }
    else { const tick = now => { gaps.push(now - prev); prev = now; if (on) requestAnimationFrame(tick); }; requestAnimationFrame(tick); }
    const t0 = performance.now(); await until(() => !q('[aria-label="流式回复"]'), 180000); on = false; onPing = null;
    const g = gaps.slice(1); const sorted = [...g].sort((a, b) => a - b);
    return { hiddenMode: document.hidden, label0, labels: labels.filter((v, i, a) => v !== a[i - 1]), ms: Math.round(performance.now() - t0), frames: g.length, worst: Math.round(Math.max(...g)), p99: Math.round(sorted[Math.floor(sorted.length * 0.99)]), over34: g.filter(x => x > 34).length, over50: g.filter(x => x > 50).length, chars: ([...document.querySelectorAll('.msg-yuan')].at(-1) || {}).textContent.length };
  });
  await snap('04-流式完');
  out.done = true; await post();
})();
