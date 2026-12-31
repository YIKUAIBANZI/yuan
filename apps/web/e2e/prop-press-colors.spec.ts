// 穷举看得见的状态：每块底色上的选中高亮、每个样式类压没压字、每个钮按下去变没变样。
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { openSettings } from './shared.ts';
import { COLORS, type ColorChoice } from '../src/ui-state.ts';
import { everyOne } from '../../core/test/prop/kit.ts';

async function highlights(page: Page, color: ColorChoice = 'lilac') {
  await page.evaluate(c => { if (c === 'lilac') delete document.documentElement.dataset.color; else document.documentElement.dataset.color = c; }, color);
  const seen: { scheme: string; token: string; lift: number; delta: number; ink: number }[] = [];
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    seen.push(...await page.evaluate(mode => {
      const cv = document.createElement('canvas'); cv.width = cv.height = 1;
      const ctx = cv.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
      const probe = document.body.appendChild(document.createElement('div'));
      // 减弱动效下仍有极短的过渡，量到的会是上一个颜色。
      probe.style.setProperty('transition', 'none', 'important');
      /** 变量解出来的颜色，叠在给定的底上。 */
      const paint = (value: string, under?: number[]) => {
        probe.style.color = value; const color = getComputedStyle(probe).color;
        ctx.clearRect(0, 0, 1, 1);
        if (under) { ctx.fillStyle = `rgb(${under.join()})`; ctx.fillRect(0, 0, 1, 1); }
        ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data] as [number, number, number, number];
      };
      const lin = (v: number) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      const lum = (c: number[]) => 0.2126 * lin(c[0] as number) + 0.7152 * lin(c[1] as number) + 0.0722 * lin(c[2] as number);
      const ratio = (a: number[], b: number[]) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
      const lab = (c: number[]) => {
        const [r, g, b] = [lin(c[0] as number), lin(c[1] as number), lin(c[2] as number)];
        const f = (t: number) => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
        const [x, y, z] = [f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047), f(0.2126 * r + 0.7152 * g + 0.0722 * b), f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883)];
        return [116 * y - 16, 500 * (x - y), 200 * (y - z)] as const;
      };
      // 样式表里当底色用过的每个变量。
      const used = new Set<string>();
      const walk = (rules: CSSRuleList) => {
        for (const rule of rules) {
          if (rule instanceof CSSStyleRule) for (const m of `${rule.style.background} ${rule.style.backgroundColor}`.matchAll(/var\((--[\w-]+)/g)) used.add(m[1] as string);
          if ('cssRules' in rule) walk((rule as CSSGroupingRule).cssRules);
        }
      };
      for (const sheet of document.styleSheets) walk(sheet.cssRules);
      const out = [...used].flatMap(token => {
        const under = paint(`var(${token})`);
        // 不透明、正文字读得清的才是写字的底；半透明的叠色和实心色块不算。
        if (under[3] < 250 || !getComputedStyle(probe).getPropertyValue(token).trim()) return [];
        const ink = paint('var(--ink)');
        if (ratio(ink, under) < 4.5) return [];
        const high = paint('var(--hl)', under.slice(0, 3));
        const [a, b] = [lab(high), lab(under)];
        return [{ scheme: mode, token, lift: ratio(high, under), delta: Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]), ink: ratio(ink, high) }];
      });
      probe.remove();
      return out;
    }, scheme));
  }
  return seen;
}

// 线、旋钮、头像底、码纸和实心色块上没有可选的字；--hl 是高亮自己。
const BARE = /^--(hl|brand|side-drop|line|line-2|line-on|knob|on-brand|av-\d|usage-hatch(-mix)?|look-lilac|logo-paper|qr-paper|swatch|ok)$/;

test('日夜每一种写字的底色上，选中高亮都分得出来，字在高亮上仍够 4.5', async ({ page, yuan }) => {
  await yuan.open(page);
  for (const color of COLORS) {
    const seen = (await highlights(page, color)).filter(s => !BARE.test(s.token)).map(s => ({ color, ...s }));
    const checked = everyOne(seen, ({ scheme, lift, delta, ink }) => {
      // 夜里的底都暗，靠明暗分；日里高亮带色（黑白是深一档的灰），靠色差分。
      if (scheme === 'dark') expect(lift).toBeGreaterThanOrEqual(1.5);
      else expect(delta).toBeGreaterThanOrEqual(5);
      expect(ink).toBeGreaterThanOrEqual(4.5);
    });
    expect(checked, color).toBeGreaterThanOrEqual(30);
    expect(new Set(seen.map(s => s.scheme)).size).toBe(2);
  }
});

// 自己的气泡是选字最多的地方，单列一条：上面那条哪天漏掉这个底色也看得出。
test('浅色下在自己的气泡里选字，看得出选中了哪几个', async ({ page, yuan }) => {
  await yuan.open(page);
  for (const color of COLORS) {
    const mine = (await highlights(page, color)).find(s => s.scheme === 'light' && s.token === '--bubble-me');
    expect(mine?.delta, color).toBeGreaterThanOrEqual(5);
  }
});

test('样式表里每个类单独挂在字上，要么整个藏着要么不透明，不拿透明度把字压淡', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.addStyleTag({ content: '* { animation: none !important; transition: none !important; }' });
  const found = await page.evaluate(() => {
    const classes = new Set<string>();
    const walk = (rules: CSSRuleList) => {
      for (const rule of rules) {
        if (rule instanceof CSSStyleRule) for (const m of rule.selectorText.matchAll(/\.(-?[a-zA-Z_][\w-]*)/g)) classes.add(m[1] as string);
        if ('cssRules' in rule) walk((rule as CSSGroupingRule).cssRules);
      }
    };
    for (const sheet of document.styleSheets) walk(sheet.cssRules);
    const host = document.body.appendChild(document.createElement('div'));
    const all = [...classes].flatMap(cls => ['button', 'span'].map(tag => {
      const el = document.createElement(tag); el.className = tag === 'button' ? `link-btn ${cls}` : cls; el.textContent = '字';
      host.append(el);
      const opacity = Number(getComputedStyle(el).opacity);
      el.remove();
      return { cls, tag, opacity };
    }));
    host.remove();
    return all;
  });
  // 表情分类签上是图不是字；进度环的底圈是 SVG 的线。
  const pictures = new Set(['emoji-tab', 'mark-track']);
  const checked = everyOne(found.filter(f => !pictures.has(f.cls)), ({ opacity }) => { expect(opacity === 0 || opacity === 1).toBe(true); });
  expect(checked).toBeGreaterThan(600);
});

/** 按住和不按时，这颗钮连里面的东西长得有没有不同。用调试协议强加 :active，不用真的按下去触发动作。 */
async function pressless(page: Page, seen: Set<string>) {
  const session = await page.context().newCDPSession(page);
  await session.send('DOM.enable'); await session.send('CSS.enable');
  const names = await page.evaluate(() => {
    const top = [...document.querySelectorAll('dialog[open]')].at(-1) ?? document.body;
    return [...top.querySelectorAll<HTMLElement>('button')].flatMap((b, i) => {
      const r = b.getBoundingClientRect(); const css = getComputedStyle(b);
      if ((b as HTMLButtonElement).disabled || r.width < 1 || r.height < 1 || css.visibility !== 'visible' || css.pointerEvents === 'none') return [];
      // 选中着的那一格按下去本来就不用变。
      if (b.matches('[aria-pressed="true"], [aria-checked="true"], [aria-current], [aria-selected="true"]')) return [];
      b.dataset.press = String(i);
      const parent = b.parentElement as HTMLElement;
      return [{ i, sig: `${parent.tagName}.${[...parent.classList].join('.')} > ${[...b.classList].join('.')}` }];
    });
  });
  const root = (await session.send('DOM.getDocument', { depth: 0 })).root.nodeId;
  const look = (i: number) => page.evaluate(n => {
    const el = document.querySelector(`[data-press="${n}"]`) as HTMLElement;
    // 有些钮的按下态画在外面那一行上（:has）。
    return [el, ...el.querySelectorAll('*'), el.parentElement as HTMLElement, el.parentElement?.parentElement as HTMLElement].flatMap(e => [null, '::before', '::after'].map(pseudo => {
      const s = getComputedStyle(e, pseudo);
      return [s.backgroundColor, s.backgroundImage, s.color, s.transform, s.scale, s.translate, s.opacity, s.filter, s.boxShadow, s.borderColor, s.outlineStyle, s.width].join('|');
    })).join('\n');
  }, i);
  const bad: string[] = [];
  for (const { i, sig } of names) {
    if (seen.has(sig)) continue;
    const { nodeId } = await session.send('DOM.querySelector', { nodeId: root, selector: `[data-press="${i}"]` });
    if (!nodeId) continue;
    seen.add(sig);
    // 鼠标在上面的样子对比按住的样子：真按下去时指针一定在它上面。
    await session.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
    const rest = await look(i);
    await session.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover', 'active'] });
    const down = await look(i);
    await session.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
    if (rest === down) bad.push(sig);
  }
  await page.evaluate(() => { for (const el of document.querySelectorAll('[data-press]')) el.removeAttribute('data-press'); });
  await session.detach();
  return bad;
}

test('主界面、任务、资料、设置每一页上能点的钮，按下去都变样', async ({ page, yuan }) => {
  // 去掉过渡，量到的就是按住时的终点样子。
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await yuan.open(page);
  await yuan.dispatch(page, '长活');
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
  const seen = new Set<string>(); const bad: string[] = [];
  const scan = async (where: string) => { for (const sig of await pressless(page, seen)) bad.push(`${where}：${sig}`); };
  await expect(page.locator('.turn-track button').first()).toBeAttached();
  await page.locator('.turn-track').hover();
  await page.locator('article[data-acts]').last().hover();
  await scan('主界面');
  await page.locator('.chat-column button.taskline-main').click();
  await expect(page.locator('.task-page')).toBeVisible();
  await scan('任务详情');
  await page.getByRole('button', { name: '返回任务列表', exact: true }).click();
  await expect(page.locator('#workspace .ws-tabs')).toBeVisible();
  for (const tab of ['全部', '定时', '今天']) {
    await page.locator('#workspace .ws-tabs').getByRole('button', { name: tab, exact: true }).click();
    await page.waitForTimeout(300);
    await scan(`任务-${tab}`);
  }
  await page.locator('button.who-main').click();
  await expect(page.locator('#workspace [data-page=memory], #workspace .ws-tabs').first()).toBeVisible();
  await page.waitForTimeout(500);
  await scan('资料');
  for (const id of ['general', 'models', 'usage', 'connectors', 'access', 'channels'] as const) {
    await openSettings(page, id);
    await page.waitForTimeout(400);
    await scan(`设置-${id}`);
  }
  expect([...seen].some(sig => sig.includes('turn-list') || sig.includes('turn-track'))).toBe(true);
  expect(seen.size).toBeGreaterThanOrEqual(30);
  expect(bad).toEqual([]);
});

/** 指着和按住时，这颗钮自己长得有没有不同。松手前先挪开，不触发动作。 */
async function held(page: Page, target: Locator) {
  await target.hover();
  await page.waitForTimeout(600);
  const look = () => target.evaluate(el => { const s = getComputedStyle(el); return [s.backgroundColor, s.backgroundImage, s.color, s.transform, s.opacity, s.filter].join(); });
  const rest = await look();
  await page.mouse.down();
  await page.waitForTimeout(600);
  const down = await look();
  await page.mouse.move(700, 400);
  await page.mouse.up();
  return down !== rest;
}

test('正和元聊着时，按住左栏元底下的团队钮也变样', async ({ page, yuan }) => {
  await yuan.open(page);
  expect(await held(page, page.locator('nav.side .chief-team'))).toBe(true);
});

test('停在别的对话时，按住左栏「元」那一行也变样', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.keyboard.press('ControlOrMeta+n');
  const chief = page.locator('nav.side .chief > .side-row');
  // 旁聊的输入框也写着「写给元」，换没换过去看左栏哪一行亮着。
  await expect(chief).not.toHaveAttribute('aria-current', /.*/);
  expect(await held(page, chief)).toBe(true);
});

test('任务右键菜单里红色的那一项，按住也变样', async ({ page, yuan }) => {
  await yuan.open(page);
  await yuan.dispatch(page, '长活');
  await page.locator('#workspace [data-row-task]').first().click({ button: 'right' });
  const danger = page.locator('.task-panel-menu .menu-item[data-danger]').first();
  await expect(danger).toBeVisible();
  expect(await held(page, danger)).toBe(true);
});
