// 对标量测：对着苹果 HIG 定的三条底线（PRD 第 8 节 q597）——文字对比度、可点范围、按下态——外加焦点样式，把每个界面日夜各量一遍。
// 用法：先起演示 `VITEST=1 node --no-warnings apps/web/e2e/design.ts`（记下它打印的 DEMO_DATA 和端口），
// 再 `node --no-warnings apps/web/e2e/audit.ts <数据目录> <端口> [输出 json]`。
// `auditPage` 和 `filterKnown` 也给 e2e 用例复用（polish.spec.ts）。
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import type { Page } from '@playwright/test';
import { createPairCode } from '../../core/src/pairing.ts';

export interface TextHit { sig: string; size: number; weight: number; ratio: number; need: number; sample: string; gradient: boolean }
export interface SmallHit { sig: string; w: number; h: number; name: string }
export interface NamedHit { sig: string; name: string }
export interface PageAudit {
  text: TextHit[]; small: SmallHit[]; noPress: NamedHit[]; noFocus: NamedHit[];
  count: number; textCount: number; minSize: number; minWeight: number; under11: number;
}

/** 量眼前这一屏：有大卡或弹层时只量最上面那层。 */
export const auditPage = (page: Page): Promise<PageAudit> => page.evaluate((): PageAudit => {
  type RGBA = [number, number, number, number];
  const cv = document.createElement('canvas'); cv.width = cv.height = 1;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('没有 canvas');
  const rgba = (c: string): RGBA => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0, (d[3] ?? 0) / 255]; };
  const over = (top: RGBA, bottom: RGBA): RGBA => { const a = top[3]; return [top[0] * a + bottom[0] * (1 - a), top[1] * a + bottom[1] * (1 - a), top[2] * a + bottom[2] * (1 - a), 1]; };
  const lum = ([r, g, b]: RGBA) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const ratio = (a: RGBA, b: RGBA) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const root = rgba(getComputedStyle(document.documentElement).backgroundColor);
  const pageBg = root[3] > 0 ? over(root, [255, 255, 255, 1]) : over(rgba(getComputedStyle(document.body).backgroundColor), [255, 255, 255, 1]);
  const bgOf = (el: Element) => {
    const stack: RGBA[] = []; let gradient = false;
    for (let e: Element | null = el; e; e = e.parentElement) {
      const s = getComputedStyle(e); if (s.backgroundImage !== 'none') gradient = true;
      const c = rgba(s.backgroundColor); if (c[3] > 0) { stack.push(c); if (c[3] >= 0.999) break; }
    }
    let bg = pageBg; for (let i = stack.length - 1; i >= 0; i--) bg = over(stack[i] as RGBA, bg);
    return { bg, gradient };
  };
  const opacityOf = (el: Element) => { let o = 1; for (let e: Element | null = el; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity); return o; };
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false;
    if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) return false;
    const s = getComputedStyle(el); if (s.visibility !== 'visible' || s.display === 'none') return false;
    if (el.closest('[inert]')) return false; return opacityOf(el) > 0.05;
  };
  const sig = (el: Element) => { const one = (e: Element) => e.tagName.toLowerCase() + (e.classList.length ? '.' + [...e.classList].slice(0, 2).join('.') : ''); return (el.parentElement ? one(el.parentElement) + ' > ' : '') + one(el); };
  // 顶层（dialog、popover）盖住时只量顶层里的。
  const top = [...document.querySelectorAll('dialog[open], :popover-open')].at(-1);
  const scope: Element = top ?? document.body;

  const text: TextHit[] = []; const fonts: [number, number][] = [];
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = (n.textContent ?? '').trim(); if (!t) continue;
    const el = n.parentElement; if (!el || !visible(el)) continue;
    if (el.closest('[aria-hidden="true"], svg, .sr-only, [disabled], [aria-disabled="true"]')) continue;
    // 裁掉了看不见的不算。
    const range = document.createRange(); range.selectNodeContents(n);
    const rr = range.getBoundingClientRect(); if (rr.width < 1 || rr.height < 1) continue;
    const hit = document.elementFromPoint(rr.left + Math.min(rr.width / 2, 4), rr.top + rr.height / 2);
    if (hit && !(el.contains(hit) || hit.contains(el))) continue;
    const s = getComputedStyle(el); const size = parseFloat(s.fontSize); const weight = Number(s.fontWeight);
    const { bg, gradient } = bgOf(el); let fg = rgba(s.color); fg[3] *= opacityOf(el); fg = over(fg, bg);
    const r = ratio(fg, bg); const need = size >= 18 || weight >= 700 ? 3 : 4.5;
    fonts.push([size, weight]);
    if (r < need) text.push({ sig: sig(el), size, weight, ratio: Math.round(r * 100) / 100, need, sample: t.slice(0, 16), gradient });
  }

  const INTERACTIVE = 'button, a[href], input:not([type=hidden]), textarea, select, summary, [role=button], [role=tab], [role=option], [role=menuitem], [role=menuitemradio], [role=radio], [role=switch], [role=checkbox], [tabindex]:not([tabindex="-1"])';
  const rules: string[] = [];
  const collect = (list: CSSRuleList) => { for (const rule of list) { if (rule instanceof CSSStyleRule) rules.push(rule.selectorText); if ('cssRules' in rule) collect((rule as CSSGroupingRule).cssRules); } };
  for (const sheet of document.styleSheets) { try { collect(sheet.cssRules); } catch { /* 跨源样式表读不了 */ } }
  const parts = (pseudo: string) => rules.filter(s => s.includes(pseudo)).flatMap(s => s.split(/,(?![^()]*\))/)).filter(s => s.includes(pseudo)).map(s => s.trim());
  const actives = parts(':active'); const focuses = parts(':focus-visible').concat(parts(':focus-within'));
  const has = (el: Element, list: string[], pseudo: string) => list.some(sel => {
    const bare = sel.split(pseudo).join(''); if (!bare.trim()) return true;
    try { return el.matches(bare) || !!el.closest(bare) && el.matches(bare.split(/\s+/).at(-1) || '*'); } catch { return false; }
  });
  // 按下态：元素自己、任一祖先（按子钮时祖先也处于 :active）或 :has() 里的那一个，去掉 :active 和伪元素后能匹配就算有。
  const pressed = (el: Element) => actives.some(sel => {
    const bare = sel.replace(/::?(after|before)/g, '').split(':active').join('').trim(); if (!bare) return true;
    try { return el.closest(bare) !== null; } catch { return false; }
  });
  const small: SmallHit[] = []; const noPress: NamedHit[] = []; const noFocus: NamedHit[] = []; let count = 0;
  for (const el of scope.querySelectorAll<HTMLElement>(INTERACTIVE)) {
    if (!visible(el) || (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') continue;
    count += 1;
    const r = el.getBoundingClientRect(); let w = r.width, h = r.height;
    for (const p of ['::after', '::before']) {
      const ps = getComputedStyle(el, p); if (ps.content === 'none' || ps.position !== 'absolute') continue;
      // 伪元素自己的宽高就是补出来的范围；用四边去减会差出浮点尾数（28 算成 27.9999）。
      const pw = parseFloat(ps.width), ph = parseFloat(ps.height);
      if (Number.isNaN(pw) || Number.isNaN(ph)) continue;
      w = Math.max(w, pw); h = Math.max(h, ph);
    }
    // 输入框整块可点：外面那层 label / 框算它的范围。
    if (/^(INPUT|TEXTAREA)$/.test(el.tagName)) {
      const box = el.closest('label, .composer, .field, .field-box, .add-task, form');
      if (box) { const br = box.getBoundingClientRect(); w = Math.max(w, br.width); h = Math.max(h, br.height); }
    }
    const name = el.getAttribute('aria-label') || (el.textContent ?? '').trim().slice(0, 12) || el.getAttribute('placeholder') || '';
    if (Math.min(w, h) < 28) small.push({ sig: sig(el), w: Math.round(w), h: Math.round(h), name });
    if (/^(BUTTON|A|SUMMARY)$/.test(el.tagName) || el.getAttribute('role')) { if (!pressed(el)) noPress.push({ sig: sig(el), name }); }
    if (!has(el, focuses, ':focus-visible') && !has(el, focuses, ':focus-within')) noFocus.push({ sig: sig(el), name });
  }
  const sizes = fonts.map(f => f[0]); const weights = fonts.map(f => f[1]);
  return { text, small, noPress, noFocus, count, textCount: fonts.length, minSize: Math.min(...sizes), minWeight: Math.min(...weights), under11: fonts.filter(f => f[0] < 11).length };
});

/**
 * 去掉几类已知不算的：
 * `.ws-resize`、`.side-resize` 是左右栏的拖柄，设计上就窄（8px）；`.turn-list` 是左边距里的轮次圆点，鼠标下故意排密（触屏另有加高），只免尺寸、按下态照查；`.mcp-paste` 是卡片里的粘贴输入区，整张卡都能点。
 * 「没有按下态」只看 button / a / summary / 带 role 的；`input`、`.chat-log`、`.usage-plot` 这类不是按钮，不报。
 */
export const filterKnown = (a: PageAudit): PageAudit => {
  const known = (x: { sig: string }) => /\.ws-resize|\.side-resize|\.mcp-paste/.test(x.sig);
  const notButton = (x: { sig: string }) => /(^|> )(input|textarea|select)\b|\.chat-log|\.usage-plot/.test(x.sig);
  return { ...a, small: a.small.filter(x => !known(x) && !/\.turn-list/.test(x.sig)), noPress: a.noPress.filter(x => !known(x) && !notButton(x)), noFocus: a.noFocus.filter(x => !known(x)) };
};

/** 失败信息里一眼看出是哪个元素、量到多少。 */
export const describeAudit = (a: PageAudit): string[] => [
  ...a.text.map(t => `对比度 ${t.ratio}（要 ${t.need}）${t.size}px/${t.weight} ${t.sig}「${t.sample}」`),
  ...a.small.map(s => `可点范围 ${s.w}x${s.h} ${s.sig}「${s.name}」`),
  ...a.noPress.map(s => `没有按下态 ${s.sig}「${s.name}」`),
];

// ---- 命令行：走一遍各个界面，打印汇总。
async function main(data: string, port: string, outFile: string | undefined) {
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await page.goto(`http://yuan.localhost:${port}/#pair=${createPairCode(data).code}`);
  await page.getByRole('button', { name: '设置', exact: true }).waitFor(); await page.waitForTimeout(1200);

  const result: Record<string, PageAudit> = {}; const errors: string[] = [];
  const snap = async (name: string) => {
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme }); await page.waitForTimeout(450);
      result[`${name}·${theme === 'light' ? '日' : '夜'}`] = await auditPage(page);
    }
    await page.emulateMedia({ colorScheme: 'light' }); await page.waitForTimeout(300);
  };
  const step = async (name: string, fn: () => Promise<void>) => { try { await fn(); } catch (e) { errors.push(`${name}: ${String((e as Error).message).split('\n')[0]}`); } };

  await step('主界面', async () => { await snap('主界面'); });
  await step('消息悬停', async () => { await page.locator('[role=log] article').nth(1).hover(); await page.waitForTimeout(300); await snap('消息悬停'); });
  await step('任务-全部', async () => { await page.getByRole('button', { name: '全部', exact: true }).click(); await page.waitForTimeout(400); await snap('任务-全部'); });
  await step('任务-定时', async () => { await page.getByRole('button', { name: '定时', exact: true }).click(); await page.waitForTimeout(400); await snap('任务-定时'); await page.getByRole('button', { name: '今天', exact: true }).click(); });
  await step('任务菜单', async () => {
    await page.locator('#workspace [data-row-task]').first().click({ button: 'right' }); await page.locator('.task-panel-menu').waitFor(); await page.waitForTimeout(300);
    await snap('任务菜单'); await page.keyboard.press('Escape');
  });
  await step('新建提醒', async () => {
    await page.getByRole('button', { name: '定时', exact: true }).click(); await page.getByRole('button', { name: '新建提醒' }).first().click(); await page.getByRole('button', { name: /^日期/ }).click(); await page.waitForTimeout(500);
    await snap('新建提醒'); await page.locator('#workspace').getByRole('button', { name: '返回', exact: true }).click(); await page.getByRole('button', { name: '今天', exact: true }).click();
  });
  await step('任务详情', async () => { await page.getByLabel('工人任务：调研插话机制', { exact: true }).click(); await page.waitForTimeout(800); await snap('任务详情'); await page.getByLabel('返回任务列表').click(); });
  await step('文件预览', async () => { await page.locator('.file-card, [data-file]').first().click(); await page.waitForTimeout(800); await snap('文件预览'); await page.keyboard.press('Escape'); });
  await step('元的资料', async () => { await page.getByRole('button', { name: /^元的资料/ }).click(); await page.waitForTimeout(800); await snap('元的资料-活动'); await page.locator('#workspace .ws-tabs').getByRole('button', { name: '配置', exact: true }).click(); await page.waitForTimeout(400); await snap('元的资料-配置'); await page.keyboard.press('Escape'); });
  await step('回任务', async () => { await page.getByRole('button', { name: '任务', exact: true }).click(); await page.waitForTimeout(300); });
  await step('搜索', async () => { await page.keyboard.press('Meta+k'); await page.keyboard.type('调研'); await page.waitForTimeout(500); await snap('搜索'); await page.locator('#side-search').fill(''); await page.keyboard.press('Escape'); });
  await step('输入有字', async () => { const box = page.getByRole('combobox', { name: '写给元的消息' }); await box.fill('随便说点什么'); await page.waitForTimeout(300); await snap('输入有字'); await box.fill(''); });
  // 左栏行悬停才出「⋯」钮，点开是那一行的菜单。
  await step('行菜单', async () => {
    const row = page.locator('nav.side .side-item', { has: page.locator('button.side-more') }).first(); await row.hover();
    await row.locator('button.side-more').click(); await page.locator('.side-menu:popover-open').waitFor(); await page.waitForTimeout(300);
    await snap('行菜单'); await page.keyboard.press('Escape');
  });
  await step('新建对话', async () => { await page.locator('nav.side').getByRole('button', { name: '旁聊', exact: true }).click({ button: 'right' }); await page.getByRole('menuitem', { name: '新建对话', exact: true }).click(); await page.locator('#new-conversation').waitFor(); await page.waitForTimeout(500); await snap('新建对话'); await page.keyboard.press('Escape'); await page.waitForTimeout(500); });
  await step('设置', async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click(); await page.locator('#settings').waitFor(); await page.waitForTimeout(500);
    const tabs = await page.locator('#settings .settings-tab').allInnerTexts();
    for (const t of tabs) { await page.locator('#settings .settings-tab', { hasText: new RegExp(`^${t}$`) }).click(); await page.waitForTimeout(700); await snap(`设置-${t}`); }
    await page.locator('#settings').getByRole('button', { name: '关闭', exact: true }).first().click();
  });
  if (outFile) writeFileSync(outFile, JSON.stringify({ errors, result }, null, 1));
  await browser.close();

  // 汇总：同一种元素只留一行；已知不算的先去掉。
  const audits = Object.entries(result).map(([screen, a]) => [screen, filterKnown(a)] as const);
  type Row<T> = T & { screens: Set<string> };
  const roll = <T extends { sig: string }>(pick: (a: PageAudit) => T[], id: (x: T) => string, better?: (x: T, old: T) => boolean): Row<T>[] => {
    const m = new Map<string, Row<T>>();
    for (const [screen, a] of audits) for (const x of pick(a)) {
      const k = id(x); const e = m.get(k) ?? { ...x, screens: new Set<string>() };
      e.screens.add(screen); if (better?.(x, e)) Object.assign(e, x, { screens: e.screens }); m.set(k, e);
    }
    return [...m.values()];
  };
  const where = (screens: Set<string>, n: number) => `${[...screens].slice(0, n).join('、')}${screens.size > n ? ` 等 ${screens.size} 处` : ''}`;
  const texts = roll(a => a.text, x => `${x.sig}|${x.size}|${x.weight}`, (x, old) => x.ratio < old.ratio).sort((a, b) => a.ratio - b.ratio);
  const total = audits.reduce((acc, [, r]) => ({ text: acc.text + r.textCount, ctl: acc.ctl + r.count }), { text: 0, ctl: 0 });
  console.log(`界面 ${audits.length} 个（含日夜），文字节点 ${total.text} 个，可点元素 ${total.ctl} 个；步骤报错：${errors.join('；') || '无'}`);
  console.log(`最小字号 ${Math.min(...audits.map(([, r]) => r.minSize))}px，最细字重 ${Math.min(...audits.map(([, r]) => r.minWeight))}，小于 11px 的文字节点 ${audits.reduce((acc, [, r]) => acc + r.under11, 0)} 个`);
  console.log(`\n对比度不够的 ${texts.length} 种：`);
  for (const t of texts) console.log(`  ${t.ratio} (<${t.need}) ${t.size}px/${t.weight} ${t.sig} 「${t.sample}」${t.gradient ? ' [底是渐变]' : ''} @ ${where(t.screens, 3)}`);
  const smalls = roll(a => a.small, x => `${x.sig}|${x.w}x${x.h}`).sort((a, b) => Math.min(a.w, a.h) - Math.min(b.w, b.h));
  console.log(`\n可点范围小于 28 的 ${smalls.length} 种（小于 20 的 ${smalls.filter(s => Math.min(s.w, s.h) < 20).length} 种）：`);
  for (const s of smalls) console.log(`  ${s.w}x${s.h} ${s.sig} 「${s.name}」 @ ${where(s.screens, 2)}`);
  const press = roll(a => a.noPress, x => x.sig); console.log(`\n没有按下态的 ${press.length} 种：`);
  for (const s of press) console.log(`  ${s.sig} 「${s.name}」 @ ${where(s.screens, 2)}`);
  const focus = roll(a => a.noFocus, x => x.sig); console.log(`\n没有焦点样式的 ${focus.length} 种：`);
  for (const s of focus) console.log(`  ${s.sig} 「${s.name}」 @ ${where(s.screens, 2)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [data, port, outFile] = process.argv.slice(2);
  if (!data || !port) throw new Error('用法：node --no-warnings apps/web/e2e/audit.ts <数据目录> <端口> [输出 json]');
  await main(data, port, outFile);
}
