// 设置的通用页和几条整张卡的规矩；Mac 壳里多一组语音权限；名字在元的资料页头上改；聊天里改设置的撤销。
import { test, expect } from './fixture.ts';
import { closeSettings, openSettings, sectionOf } from './shared.ts';

test('通用页：称呼、外观、对话、本机、设备、版本；名字在资料页，没有别的菜单项', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'general');
  const general = sectionOf(page, 'general');
  for (const name of ['称呼', '外观', '对话', '本机', '设备', '版本']) await expect(general.getByRole('region', { name, exact: true })).toBeVisible();
  await expect(general.getByRole('textbox', { name: '名字', exact: true })).toHaveCount(0);
  await expect(general.getByRole('switch', { name: '显示原始数据' })).toHaveCount(0);
  await expect(page.locator('#settings .menu-item')).toHaveCount(0);
  // 浏览器里没有 Mac 壳的语音桥，就不画语音权限这组。
  await expect(general.getByRole('region', { name: '语音输入' })).toHaveCount(0);
});

test('通用页的语音输入：只列没给的权限，点一下当场去要，都给了这一组就没了', async ({ page, yuan }) => {
  // 替身照原生的样子回行：麦克风拒过、识别没问过；点「允许」就过，点「去系统设置」由主人在那边改。
  await page.addInitScript(() => {
    const w = window as unknown as { __grants: string[]; webkit: unknown };
    const access: Record<string, 'granted' | 'unasked' | 'denied'> = { microphone: 'denied', speech: 'unasked' };
    const row = (id: string) => ({ id, label: id === 'microphone' ? '麦克风' : '语音识别', granted: access[id] === 'granted',
      state: { granted: '已允许', unasked: '没允许', denied: '被拒了' }[access[id] ?? 'denied'],
      action: { granted: null, unasked: '允许', denied: '打开系统设置' }[access[id] ?? 'denied'] });
    w.__grants = [];
    w.webkit = { messageHandlers: { yuanSpeech: { postMessage: async (c: { op: string; permission?: string }) => {
      if (c.op === 'grant' && c.permission) { w.__grants.push(c.permission); if (access[c.permission] === 'unasked') access[c.permission] = 'granted'; }
      if (c.op === 'allow-in-system-settings') access.microphone = 'granted';
      return ['microphone', 'speech'].map(row);
    } } } };
  });
  await yuan.open(page);
  await openSettings(page, 'general');
  const voice = sectionOf(page, 'general').getByRole('region', { name: '语音输入' });
  const row = (label: string) => voice.locator('.set-row').filter({ hasText: label });
  await expect(row('麦克风')).toContainText('被拒了');
  await expect(row('语音识别')).toContainText('没允许');
  await row('语音识别').getByRole('button', { name: '允许', exact: true }).click();
  await expect(row('语音识别')).toHaveCount(0);
  await row('麦克风').getByRole('button', { name: '打开系统设置', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { __grants: string[] }).__grants)).toEqual(['speech', 'microphone']);
  // 主人在系统设置里打开后回到元：不用刷新，几秒内自己变。
  await page.evaluate(() => (window as unknown as { webkit: { messageHandlers: { yuanSpeech: { postMessage: (c: unknown) => Promise<unknown> } } } }).webkit.messageHandlers.yuanSpeech.postMessage({ op: 'allow-in-system-settings' }));
  await expect(voice).toHaveCount(0, { timeout: 5000 });
});

test('推进去的页按 Esc 先退一层，再按一次才关掉设置', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'channels');
  await sectionOf(page, 'channels').locator('li[data-channel=telegram] .entry-open').click();
  const pushed = page.locator('#settings .settings-pushed');
  await expect(pushed).toContainText('Telegram');
  await page.keyboard.press('Escape');
  await expect(pushed).toHaveCount(0);
  await expect(page.locator('#settings')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#settings')).toBeHidden();
});

test('名字：在元的资料页头上改了回车，刷新后输入框、对话头、标签页标题都是新名字', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.locator('button.who-main').click();
  const input = page.locator('#workspace div.profile-who').getByLabel('名字', { exact: true });
  await input.fill('小元');
  await input.press('Enter');
  await expect(page).toHaveTitle(/^小元/);
  await expect(page.locator('.chat-head .who-name')).toHaveText('小元');
  await page.reload();
  await expect(page).toHaveTitle(/^小元/);
  await expect(page.locator('.chat-head .who-name')).toHaveText('小元');
  await page.locator('button.who-main').click();
  await expect(page.locator('#workspace div.profile-who').getByLabel('名字', { exact: true })).toHaveValue('小元');
});

test('聊天里改设置：回话下面有「撤销」；撤销后那一行写已撤销，刷新还在', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ toolCalls: [{ name: 'change_setting', arguments: { setting: 'report_mode', value: 'all_done' } }], text: '好' }, { text: '汇报方式改好了' });
  await closeSettings(page);
  await yuan.send(page, '以后全做完再跟我说');
  const change = page.locator('ul.set-changes li.set-change');
  await expect(change).toContainText('汇报方式已改为：全部做完才说', { timeout: 20000 });
  await change.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(change).toContainText('已撤销');
  await page.reload();
  await expect(page.locator('ul.set-changes li.set-change')).toContainText('已撤销');
});

test('设置大卡：宽窗分区栏够宽、内容列 680；窗口收窄先让分区栏；再窄分区横排', async ({ page, yuan }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await yuan.open(page);
  await openSettings(page, 'general');
  const nav = page.locator('#settings .settings-nav');
  // 量 offset 尺寸：弹出动画的缩放不算在内。
  const width = () => nav.evaluate(el => (el as HTMLElement).offsetWidth);
  const columns = () => sectionOf(page, 'general').locator('.sheet-body > *').evaluateAll(list => list.map(el => (el as HTMLElement).offsetWidth));
  await expect.poll(width).toBeGreaterThanOrEqual(260);
  const wide = await width();
  expect(new Set(await columns())).toEqual(new Set([680]));

  await page.setViewportSize({ width: 1000, height: 900 });
  await expect.poll(width).toBeLessThan(wide);
  expect(await width()).toBeGreaterThanOrEqual(200);
  const narrow = await columns();
  expect(narrow.length).toBeGreaterThan(0);
  expect(Math.min(...narrow)).toBeGreaterThanOrEqual(400);

  await page.setViewportSize({ width: 700, height: 900 });
  const tops = () => nav.locator('.settings-tab').evaluateAll(list => list.map(el => (el as HTMLElement).getBoundingClientRect().top));
  await expect.poll(async () => new Set((await tops()).map(Math.round)).size).toBe(1);
});

test('左栏和设置里的两格搜索一样高', async ({ page, yuan }) => {
  await yuan.open(page);
  const height = (selector: string) => page.locator(selector).evaluate(el => (el as HTMLElement).offsetHeight);
  const left = await height('nav.side .side-search');
  await openSettings(page, 'general');
  expect(await height('#settings .settings-nav .side-search')).toBe(left);
});
