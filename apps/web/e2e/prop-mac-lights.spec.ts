// Mac 壳的红绿灯是原生控件，画在网页之上：网页里能点的东西一旦落在它底下就点不着了。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { forAll } from '../../core/test/prop/kit.ts';

// 和 apps/mac/Yuan.swift 同一套摆法：左起 19，钮宽 14，中线在 56 高那一行正中；多出 20 的灯距按两倍多让。
const lightsRight = (gap: number) => 19 + 2 * gap + 14;
async function shell(page: Page, gap: number) {
  await page.evaluate((extra) => {
    const root = document.documentElement;
    root.setAttribute('data-mac-lights', ''); root.setAttribute('data-mac-vibrant', '');
    root.style.setProperty('--lights-extra', `${extra}px`);
  }, (gap - 20) * 2);
}
const settle = (page: Page) => page.evaluate(async () => {
  await Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => null)));
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
});
/** 红绿灯那一块底下、网页自己认为点得到的控件。 */
const covered = (page: Page, right: number) => page.evaluate((edge) => {
  const out: string[] = [];
  for (const el of document.querySelectorAll('button, a[href], input, textarea, select, [role="button"], [role="tab"]')) {
    const r = el.getBoundingClientRect();
    const left = Math.max(r.left, 19), end = Math.min(r.right, edge), top = Math.max(r.top, 21), bottom = Math.min(r.bottom, 35);
    if (end - left < 0.5 || bottom - top < 0.5) continue;
    const hit = document.elementFromPoint((left + end) / 2, (top + bottom) / 2);
    if (hit && (el === hit || el.contains(hit))) out.push(`${el.getAttribute('aria-label') ?? el.textContent} @${Math.round(r.left)},${Math.round(r.top)}`);
  }
  return out;
}, right);

test('系统灯距多大、窗口多宽、哪一栏开着，看板左上角都没有控件压在红绿灯底下', async ({ page, yuan }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await yuan.open(page);
  let cases = 0, expandSeen = 0;
  const sideSeen = new Set<string>(), surfaces = new Set<string>();
  await forAll((d) => ({
    gap: d.int(20, 28), width: d.pick([380, 520, 700, 761, 900, 1100, 1320, 1600]), height: d.int(520, 1000),
    collapse: d.bool(), surface: d.pick(['chat', 'workspace', 'settings'] as const),
  }), async ({ gap, width, height, collapse, surface }) => {
    await page.setViewportSize({ width: 1320, height: 860 });
    await page.reload();
    await expect(page.getByRole('combobox', { name: '写给元的消息', exact: true })).toBeVisible();
    await shell(page, gap);
    const board = page.locator('main.board');
    const mode = await board.getAttribute('data-side');
    if (collapse !== (mode === 'collapsed')) await page.keyboard.press('Meta+Control+s');
    await expect(board).toHaveAttribute('data-side', collapse ? 'collapsed' : 'open');
    if ((await board.getAttribute('data-workspace') === 'open') !== (surface === 'workspace')) await page.keyboard.press('ControlOrMeta+\\');
    await page.setViewportSize({ width, height });
    if (surface === 'settings') { await page.keyboard.press('ControlOrMeta+,'); await expect(page.locator('#settings')).toBeVisible(); }
    await page.mouse.move(width - 1, height - 1);
    await settle(page);
    const at = `灯距 ${gap}，${width}×${height}，左栏${collapse ? '收起' : '开'}，${surface}`;
    expect(await covered(page, lightsRight(gap)), at).toEqual([]);
    sideSeen.add(await board.getAttribute('data-side') ?? '');
    surfaces.add(surface);
    // 收起左栏时第一颗钮紧挨着灯：灯距变了，它离灯的空当不变。
    const expand = page.getByRole('button', { name: '展开侧边栏', exact: true });
    if (surface === 'chat' && collapse && width > 760 && await expand.isVisible()) {
      const box = await expand.boundingBox();
      expect((box?.x ?? 0) - lightsRight(gap), at).toBeCloseTo(11, 0);
      expandSeen++;
    }
    cases++;
  }, { runs: 40, seed: 3 });
  expect(cases).toBe(40);
  expect(expandSeen).toBeGreaterThan(2);
  expect(sideSeen.size).toBeGreaterThan(1);
  expect(surfaces.size).toBe(3);
});

// 灯是原生控件不跟着 ⌘- 缩，网页让出的那一截却跟着缩；这里用放大的视口和缩小的灯框模拟 pageZoom。
test.fail('反例：灯距 23、缩放 0.8、左栏收起时，展开钮的左缘 90 落在灯的右缘 98.75 里面', async ({ page, yuan }) => {
  const zoom = 0.8;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await yuan.open(page);
  await page.setViewportSize({ width: 1320 / zoom, height: 860 / zoom });
  await shell(page, 23);
  await page.keyboard.press('Meta+Control+s');
  await expect(page.locator('main.board')).toHaveAttribute('data-side', 'collapsed');
  await settle(page);
  const box = await page.getByRole('button', { name: '展开侧边栏', exact: true }).boundingBox();
  expect(box?.x ?? 0).toBeGreaterThanOrEqual(lightsRight(23) / zoom);
});
