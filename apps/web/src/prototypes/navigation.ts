import '../styles/tokens.css';
import './navigation.css';
import { bodyOf, questions, segments } from './navigation-fixture.ts';
import { dayGroups, dotWindow, keyTarget, loadStart, timeRatio } from './navigation-model.ts';
import type { Variant } from './navigation-model.ts';

const root = document.querySelector<HTMLDivElement>('#prototype');
if (!root) throw new Error('缺少原型入口');
root.innerHTML = `
  <header class="proto-head"><div><span class="proto-kicker">元 / 交互研究</span><h1>回到聊过的地方</h1></div><span class="proto-badge">合成数据 · 可评审原型</span></header>
  <main class="proto-main">
    <section class="proto-controls" aria-label="原型设置">
      <div class="proto-tabs" role="tablist" aria-label="导航方案">
        <button role="tab" id="tab-paged" data-variant="paged" aria-controls="preview">A · 翻页点</button>
        <button role="tab" id="tab-centered" data-variant="centered" aria-controls="preview">B · 居中点窗</button>
        <button role="tab" id="tab-timeline" data-variant="timeline" aria-controls="preview">C · 时间刻度 + 按天</button>
      </div>
      <label>点数实验 <select aria-label="点数"><option>5</option><option selected>7</option><option>9</option></select></label>
    </section>
    <section id="preview" role="tabpanel" class="proto-preview">
      <div class="proto-chat-head"><strong>与元的对话</strong><span>42 段 · 11/23—12/12</span></div>
      <div class="proto-conversation">
        <div class="proto-flow"><div class="proto-history"><button data-action="older">加载更早 7 段</button><span id="loaded"></span></div>
          <div class="proto-transcript" tabindex="0" role="region" aria-label="对话正文"></div>
        </div>
        <aside class="proto-aside"><nav aria-label="对话段导航" tabindex="0"></nav><p class="proto-keyhint">↑ ↓ / ← → 逐段 · Home 最早 · End 最新</p></aside>
      </div>
      <footer class="proto-footer"><span role="status" id="position" aria-live="polite"></span><button data-action="latest">回到最新</button></footer>
    </section>
    <section class="proto-verdict"><h2>优先评审 C，A 作为轻量备选</h2><p>知道日期时，时间刻度与按天话题列表更直接；只回看附近几段时，A 的 7 点更紧凑。B 的当前点更稳定，但长距离跨窗移动成本高。以上是原型判断，尚无真人实测。</p>
      <div class="proto-comparison"><p><strong>A · 翻页 7 点</strong><br>每页位置固定；跨页会换一整组。</p><p><strong>B · 居中滑动点窗</strong><br>当前段尽量居中；两端停止居中，保留全部段。</p><p><strong>C · 时间比例刻度</strong><br>空白日也占距离；密集日期用按天列表消歧。</p></div>
      <details><summary>6 道查找题与测试边界</summary><ol>${questions.map(q => `<li>${q.title}</li>`).join('')}</ol><p>脚本点击与计时见正式对比文档。真人耗时：—；真实聊天统计：未做。一个点是一段，不把同话题合并。早期正文按需合成加载，不表示已经接通真实历史 API。</p></details>
    </section>
  </main>`;

const chat = root.querySelector<HTMLDivElement>('.proto-transcript');
const nav = root.querySelector<HTMLElement>('nav');
const position = root.querySelector<HTMLElement>('#position');
if (!chat || !nav || !position) throw new Error('缺少原型区域');
const days = dayGroups(segments);
let variant: Variant = 'paged';
let size = 7;
let active = segments.length - 1;
let start = segments.length - 7;
let selectedDay = segments[active]?.day ?? '';
let pending = 0;
let loading = false;

function renderChat() {
  if (!chat) return;
  chat.innerHTML = segments.slice(start).map(s => `<section class="proto-segment" data-index="${s.index}" aria-label="${s.title}"><h2>${s.day} · ${s.title}</h2>${bodyOf(s).map(m => `<div class="proto-message" data-who="${m.who}"><small>${m.who}</small><p>${m.text}</p></div>`).join('')}</section>`).join('');
}

function renderNav() {
  if (!root || !nav || !position) return;
  const focused = document.activeElement instanceof HTMLElement && nav.contains(document.activeElement) ? document.activeElement.dataset.focus : undefined;
  root.querySelectorAll<HTMLElement>('[data-variant]').forEach(tab => {
    const selected = tab.dataset.variant === variant;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
  });
  root.querySelector('#preview')?.setAttribute('aria-labelledby', `tab-${variant}`);
  const segment = segments[active];
  position.textContent = loading ? '正在加载早期正文…' : `第 ${active + 1} / ${segments.length} 段 · ${segment?.day} · ${segment?.topic}`;
  root.querySelector('#loaded')?.replaceChildren(`正文已载 ${segments.length - start} / ${segments.length} 段`);
  const older = root.querySelector<HTMLButtonElement>('[data-action="older"]');
  if (older) { older.disabled = loading || start === 0; older.textContent = start === 0 ? '已到最早' : '加载更早 7 段'; }
  nav.dataset.active = String(active);
  nav.dataset.variant = variant;
  if (variant === 'timeline') {
    const first = segments[0]?.at ?? 0;
    const last = segments.at(-1)?.at ?? first;
    nav.innerHTML = `<h2>按时间找</h2><div class="proto-scale" aria-label="按经过时间比例排列的日期">${days.map((d, i) => `<button data-day="${d.day}" data-focus="${d.day}" aria-label="${d.day}" aria-pressed="${d.day === selectedDay}" title="${d.day} · ${d.segments.length} 段" style="--position:${timeRatio(d.segments[0]?.at ?? first, first, last)}"><span>│</span><small>${i % 3 === 0 || i === days.length - 1 ? d.day.slice(5).replace('-', '/') : ''}</small></button>`).join('')}</div>
      <label class="proto-day-picker">日期 <select aria-label="选择日期">${days.map(d => `<option ${d.day === selectedDay ? 'selected' : ''}>${d.day}</option>`).join('')}</select></label>
      <h3>${selectedDay}</h3><div class="proto-day-list">${days.find(d => d.day === selectedDay)?.segments.map(s => segmentButton(s.index, false)).join('') ?? ''}</div>`;
  } else {
    const window = dotWindow(variant, active, size, segments.length);
    nav.innerHTML = `<h2>${variant === 'paged' ? `第 ${Math.floor(active / size) + 1} / ${Math.ceil(segments.length / size)} 页` : '当前段居中'}</h2><div class="proto-nav-actions"><button data-action="previous" data-focus="previous" ${(variant === 'paged' ? window.start === 0 : active === 0) ? 'disabled' : ''}>${variant === 'paged' ? '上一页' : '向前一段'}</button><span>${window.start + 1}—${window.end}</span><button data-action="next" data-focus="next" ${window.end === segments.length && (variant === 'paged' || active === segments.length - 1) ? 'disabled' : ''}>${variant === 'paged' ? '下一页' : '向后一段'}</button></div><div class="proto-dots">${segments.slice(window.start, window.end).map(s => segmentButton(s.index, true)).join('')}</div>`;
  }
  if (focused) nav.querySelector<HTMLElement>(`[data-focus="${focused}"]`)?.focus({ preventScroll: true });
}

function segmentButton(index: number, dot: boolean) {
  const s = segments[index];
  if (!s) return '';
  return `<button class="${dot ? 'proto-dot' : 'proto-day-row'}" data-target="${index}" data-focus="segment-${index}" aria-label="${s.day} ${s.title}" ${active === index ? 'aria-current="location"' : ''} title="${s.day} ${s.title}">${dot ? `<span class="proto-dot-mark">${index + 1}</span>` : `<span>${index + 1}</span>`}<span>${s.topic}<small>${s.day.slice(5)} · 第 ${index + 1} 段</small></span></button>`;
}

async function jump(index: number) {
  const request = ++pending;
  const target = Math.max(0, Math.min(segments.length - 1, index));
  const nextStart = loadStart(start, target, 7);
  if (nextStart < start || loading) {
    loading = true;
    renderNav();
    // 仅模拟异步历史加载；没有读取真实对话或调用 core。
    await new Promise(resolve => setTimeout(resolve, 120));
    if (request !== pending) return;
    start = nextStart;
    renderChat();
  }
  loading = false;
  active = target;
  selectedDay = segments[active]?.day ?? '';
  renderNav();
  const section = chat?.querySelector<HTMLElement>(`[data-index="${active}"]`);
  if (chat && section) chat.scrollTop = section.offsetTop;
}

async function loadOlder() {
  if (!chat || loading || start === 0) return;
  const request = ++pending;
  loading = true;
  renderNav();
  const oldHeight = chat.scrollHeight;
  const oldTop = chat.scrollTop;
  await new Promise(resolve => setTimeout(resolve, 120));
  if (request !== pending) return;
  start = Math.max(0, start - 7);
  renderChat();
  chat.scrollTop = oldTop + chat.scrollHeight - oldHeight;
  loading = false;
  renderNav();
}

root.addEventListener('click', event => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
  if (!button || button.disabled) return;
  if (button.dataset.variant) {
    variant = button.dataset.variant as Variant;
    selectedDay = segments[active]?.day ?? '';
    renderNav();
  } else if (button.dataset.target !== undefined) void jump(Number(button.dataset.target));
  else if (button.dataset.day) { selectedDay = button.dataset.day; renderNav(); }
  else if (button.dataset.action === 'latest') void jump(segments.length - 1);
  else if (button.dataset.action === 'older') void loadOlder();
  else if (button.dataset.action === 'previous' || button.dataset.action === 'next') {
    const direction = button.dataset.action === 'previous' ? -1 : 1;
    const window = dotWindow(variant, active, size, segments.length);
    void jump(variant === 'paged' ? (direction < 0 ? window.start - size : window.end) : active + direction);
  }
});
root.addEventListener('change', event => {
  const select = event.target as HTMLSelectElement;
  if (select.getAttribute('aria-label') === '点数') size = Number(select.value);
  else if (select.getAttribute('aria-label') === '选择日期') selectedDay = select.value;
  renderNav();
});
root.querySelector('.proto-tabs')?.addEventListener('keydown', event => {
  const e = event as KeyboardEvent;
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  e.preventDefault();
  const variants: Variant[] = ['paged', 'centered', 'timeline'];
  const index = variants.indexOf(variant);
  variant = variants[e.key === 'Home' ? 0 : e.key === 'End' ? 2 : (index + (e.key === 'ArrowRight' ? 1 : 2)) % 3] ?? 'paged';
  renderNav();
  root.querySelector<HTMLElement>(`[data-variant="${variant}"]`)?.focus();
});
for (const area of [nav, chat]) area.addEventListener('keydown', event => {
  if ((event.target as HTMLElement).closest('select')) return;
  const target = keyTarget(event.key, active, segments.length);
  if (target === null) return;
  event.preventDefault();
  void jump(target).then(() => {
    if (area === nav) nav.querySelector<HTMLElement>(`[data-target="${active}"]`)?.focus({ preventScroll: true });
  });
});
chat.addEventListener('scroll', () => {
  if (loading) return;
  const sections = [...chat.querySelectorAll<HTMLElement>('[data-index]')];
  const current = sections.findLast(s => s.offsetTop <= chat.scrollTop + 36);
  if (!current) return;
  const index = Number(current.dataset.index);
  if (index === active) return;
  active = index;
  selectedDay = segments[index]?.day ?? '';
  renderNav();
});
renderChat();
renderNav();
void jump(active);
