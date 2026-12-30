// 任务详情跟着工人往下走、换页不抢焦点。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { openConfig } from './shared.ts';
import { forAll } from '../../core/test/prop/kit.ts';

const frames = (page: Page) => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));

test.describe(() => {
  test.use({ workerScene: 'stream:300:120:1' });
  test('步骤不断进来时随便翻随便点：没翻上去就贴着底，翻上去就不被拉走', async ({ page, yuan }) => {
    await yuan.open(page);
    await yuan.dispatch(page, '长活');
    await page.locator('.chat-column button.taskline-main').click();
    const body = page.locator('.task-page .thread-body');
    await expect(body).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 320 });
    const at = () => body.evaluate(el => ({ top: el.scrollTop, height: el.scrollHeight, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
    // 旧步骤会收起，高度不一定涨：等正文换了字。
    const grow = async () => { const was = await body.textContent(); await expect.poll(() => body.textContent()).not.toBe(was); await frames(page); };
    await expect.poll(async () => (await at()).height - 320).toBeGreaterThan(40);
    await frames(page);
    // 打开就停在最底下。
    expect((await at()).gap).toBeLessThan(2);
    let pinned = true; let followed = 0; let held = 0;
    // 序列固定一条长的跑一遍：状态是一步步攒出来的，重放收缩对不上。
    const ops: ('wait' | 'up' | 'bottom' | 'click')[] = [];
    await forAll((d) => d.list(() => d.pick(['wait', 'up', 'bottom', 'click', 'wait'] as const), 24, 24), list => { ops.push(...list); }, { runs: 1 });
    for (const [i, op] of ops.entries()) {
      await body.hover();
      if (op === 'up') { await page.mouse.wheel(0, -90); await expect.poll(async () => (await at()).gap).toBeGreaterThan(1); pinned = false; }
      if (op === 'bottom') { await page.mouse.wheel(0, 100_000); await frames(page); pinned = true; }
      // 点在正文里（看某一步）之后不再跟。
      if (op === 'click' && (await at()).gap < 2) { await body.click({ position: { x: 12, y: 3 } }); pinned = false; }
      // 滚轮是带动画的：停稳了再记位置。
      await body.evaluate(el => new Promise<void>(done => { let last = -1; let same = 0; const tick = () => { same = el.scrollTop === last ? same + 1 : 0; last = el.scrollTop; if (same >= 8) done(); else requestAnimationFrame(tick); }; requestAnimationFrame(tick); }));
      const before = await at();
      await grow();
      const after = await at();
      if (pinned) { expect(after.gap, `第 ${i} 步 ${op}`).toBeLessThan(2); followed++; }
      // 旧步骤收起会让高度和 scrollTop 变：被拉走指的是到了底，或者往下挪了还离底更近。
      else { expect(after.gap < 2 || (after.top > before.top + 2 && after.gap < before.gap - 3), `第 ${i} 步 ${op} ${JSON.stringify([before, after])}`).toBe(false); held++; }
    }
    expect(followed).toBeGreaterThanOrEqual(6);
    expect(held).toBeGreaterThanOrEqual(6);
  });
});

test('换页落焦来得多晚，已经点进右栏输入框打字的焦点都不被抢走', async ({ page, yuan }) => {
  await page.addInitScript(() => {
    const raf = window.requestAnimationFrame.bind(window); const caf = window.cancelAnimationFrame.bind(window);
    const late = window as { slow?: number };
    window.requestAnimationFrame = cb => late.slow ? window.setTimeout(() => raf(cb), late.slow) : raf(cb);
    window.cancelAnimationFrame = id => { window.clearTimeout(id); caf(id); };
  });
  await yuan.open(page);
  await yuan.dispatch(page, '长活');
  const slow = (ms: number) => page.evaluate(n => { (window as { slow?: number }).slow = n; }, ms);
  const pages = {
    memory: {
      from: async () => {
        const who = page.locator('button.who-main');
        if (await who.getAttribute('aria-pressed') !== 'true') await who.click();
        if (!await page.locator('#workspace [data-page=memory]').isVisible()) await openConfig(page);
        await expect(page.locator('#workspace [data-page=memory]')).toBeVisible();
      },
      go: () => page.locator('#workspace [data-page=memory]').click(),
      field: () => page.getByRole('textbox', { name: '偏好 内容' }),
    },
    task: {
      from: async () => { await expect(page.locator('.chat-column button.taskline-main')).toBeVisible(); },
      go: () => page.locator('.chat-column button.taskline-main').click(),
      field: () => page.locator('.task-page form.thread-input .bar-input'),
    },
  };
  let typedBeforeLanding = 0; const seen = new Set<string>();
  await forAll((d) => ({ which: d.pick(['memory', 'task'] as const), delay: d.int(250, 900) }), async ({ which, delay }) => {
    const it = pages[which];
    // 每个例子从头载入，收缩时重放才对得上。
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await it.from();
    await page.waitForTimeout(500);
    await slow(delay);
    const start = Date.now();
    await it.go();
    const field = it.field();
    await field.click();
    await page.keyboard.type('a');
    if (Date.now() - start < delay) typedBeforeLanding++;
    await page.waitForTimeout(delay + 250);
    await expect(field).toBeFocused({ timeout: 500 });
    seen.add(which);
  }, { runs: 8 });
  expect(typedBeforeLanding).toBeGreaterThanOrEqual(3);
  expect(seen.size).toBe(2);
});
