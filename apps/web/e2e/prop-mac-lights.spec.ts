// Mac 壳的红绿灯是原生控件，画在网页之上：网页里能点的东西一旦落在它底下就点不着了。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { openTaskDetail, seedDoneTask } from './shared.ts';
import { forAll } from '../../core/test/prop/kit.ts';

// 和 apps/mac/Yuan.swift 同一套摆法（窗口坐标）：左起 19，钮宽钮高 14，中线在「56 × 缩放倍数」那一行正中；多出 20 的灯距按两倍多让。
const lightsRight = (gap: number) => 19 + 2 * gap + 14;
async function shell(page: Page, gap: number, zoom = 1) {
  await page.evaluate(([extra, times]) => {
    const root = document.documentElement;
    root.setAttribute('data-mac-lights', ''); root.setAttribute('data-mac-vibrant', '');
    root.style.setProperty('--lights-extra', `${extra}px`); root.style.setProperty('--lights-zoom', `${times}`);
  }, [(gap - 20) * 2, zoom] as const);
}
/** pageZoom 下网页的视口是窗口除以倍数。 */
const viewport = (width: number, height: number, zoom: number) => ({ width: Math.round(width / zoom), height: Math.round(height / zoom) });
const settle = (page: Page) => page.evaluate(async () => {
  await Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => null)));
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
});
/** 红绿灯那一块底下、网页自己认为点得到的控件。 */
const covered = (page: Page, gap: number, zoom = 1) => page.evaluate(([right, times]) => {
  const out: string[] = [];
  for (const el of document.querySelectorAll('button, a[href], input, textarea, select, [role="button"], [role="tab"]')) {
    const r = el.getBoundingClientRect();
    // 灯的框是窗口坐标，CSS 坐标除回倍数再比。
    const left = Math.max(r.left, 19 / times), end = Math.min(r.right, right / times), top = Math.max(r.top, 28 - 7 / times), bottom = Math.min(r.bottom, 28 + 7 / times);
    if (end - left < 0.5 || bottom - top < 0.5) continue;
    const hit = document.elementFromPoint((left + end) / 2, (top + bottom) / 2);
    if (hit && (el === hit || el.contains(hit))) out.push(`${el.getAttribute('aria-label') ?? el.textContent} @${Math.round(r.left)},${Math.round(r.top)}`);
  }
  return out;
}, [lightsRight(gap), zoom] as const);

test('系统灯距多大、缩放几倍、窗口多宽、哪一栏开着，看板左上角都没有控件压在红绿灯底下', async ({ page, yuan }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await yuan.open(page);
  let cases = 0, expandSeen = 0;
  const sideSeen = new Set<string>(), surfaces = new Set<string>();
  await forAll((d) => ({
    gap: d.int(20, 28), width: d.pick([380, 520, 700, 761, 900, 1100, 1320, 1600]), height: d.int(520, 1000),
    collapse: d.bool(), surface: d.pick(['chat', 'workspace', 'settings'] as const), zoom: d.pick([0.6, 0.8, 1, 1.3, 2]),
  }), async ({ gap, width, height, collapse, surface, zoom }) => {
    await page.setViewportSize({ width: 1320, height: 860 });
    await page.reload();
    await expect(page.getByRole('combobox', { name: '写给元的消息', exact: true })).toBeVisible();
    await shell(page, gap, zoom);
    const board = page.locator('main.board');
    const mode = await board.getAttribute('data-side');
    if (collapse !== (mode === 'collapsed')) await page.keyboard.press('Meta+Control+s');
    await expect(board).toHaveAttribute('data-side', collapse ? 'collapsed' : 'open');
    if ((await board.getAttribute('data-workspace') === 'open') !== (surface === 'workspace')) await page.keyboard.press('ControlOrMeta+\\');
    const view = viewport(width, height, zoom);
    await page.setViewportSize(view);
    if (surface === 'settings') { await page.keyboard.press('ControlOrMeta+,'); await expect(page.locator('#settings')).toBeVisible(); }
    await page.mouse.move(view.width - 1, view.height - 1);
    await settle(page);
    const at = `灯距 ${gap}，缩放 ${zoom}，${width}×${height}，左栏${collapse ? '收起' : '开'}，${surface}`;
    expect(await covered(page, gap, zoom), at).toEqual([]);
    sideSeen.add(await board.getAttribute('data-side') ?? '');
    surfaces.add(surface);
    // 收起左栏时第一颗钮紧挨着灯：灯距、倍数变了，它离灯的空当（网页尺寸里）不变。
    const expand = page.getByRole('button', { name: '展开侧边栏', exact: true });
    if (surface === 'chat' && collapse && view.width > 760 && await expand.isVisible()) {
      const box = await expand.boundingBox();
      expect((box?.x ?? 0) - lightsRight(gap) / zoom, at).toBeCloseTo(11, 0);
      expandSeen++;
    }
    cases++;
  }, { runs: 40, seed: 3 });
  expect(cases).toBe(40);
  expect(expandSeen).toBeGreaterThan(2);
  expect(sideSeen.size).toBeGreaterThan(1);
  expect(surfaces.size).toBe(3);
});

// 灯是原生控件不跟着 ⌘+ ⌘- 缩，网页让出的那一截却跟着缩；这里用放大缩小的视口和灯框模拟 pageZoom。
test('⌘+ ⌘- 缩到哪一档、左栏收起时，展开侧边栏钮都在灯的右边，点得着', async ({ page, yuan }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await yuan.open(page);
  const board = page.locator('main.board');
  // 倍数的上下限和步长同壳里的缩放菜单。
  for (const gap of [20, 23]) for (let tenth = 6; tenth <= 20; tenth++) {
    const zoom = tenth / 10, at = `灯距 ${gap}，缩放 ${zoom}`;
    await page.setViewportSize(viewport(1320, 860, zoom));
    await page.evaluate(() => { localStorage.clear(); });
    await page.reload();
    await expect(page.getByRole('combobox', { name: '写给元的消息', exact: true })).toBeVisible();
    await shell(page, gap, zoom);
    // 倍数大到视口窄了，左栏本来就收着。
    if (await board.getAttribute('data-side') === 'open') await page.keyboard.press('Meta+Control+s');
    await expect(board, at).toHaveAttribute('data-side', 'collapsed');
    await settle(page);
    const box = await page.getByRole('button', { name: '展开侧边栏', exact: true }).boundingBox();
    expect(box?.x ?? 0, at).toBeGreaterThanOrEqual(lightsRight(gap) / zoom);
    expect(await covered(page, gap, zoom), at).toEqual([]);
  }
});

test('文件预览放大盖住整个窗口时，页头的返回钮不压在红绿灯底下', async ({ page, yuan }) => {
  const id = seedDoneTask(yuan, '调研', [['out-a', '甲.md', '# 甲']], ['甲.md']);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await yuan.open(page);
  for (const gap of [20, 23]) for (const zoom of [0.8, 1]) {
    const at = `灯距 ${gap}，缩放 ${zoom}`;
    await page.setViewportSize(viewport(1320, 860, zoom));
    await page.evaluate(() => { localStorage.clear(); });
    await page.reload();
    await openTaskDetail(page, id);
    await page.locator('#workspace [data-row-file=out-a]').click();
    const preview = page.locator('section.file-preview');
    await preview.getByRole('button', { name: '放大', exact: true }).click();
    await expect(preview).toHaveAttribute('data-zoom', 'true');
    await shell(page, gap, zoom);
    await settle(page);
    const box = await preview.locator('.thread-head').getByRole('button', { name: /^返回/ }).boundingBox();
    expect(box?.x ?? 0, at).toBeGreaterThanOrEqual(lightsRight(gap) / zoom);
    expect(await covered(page, gap, zoom), at).toEqual([]);
  }
});
