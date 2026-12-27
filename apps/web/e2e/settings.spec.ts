// 设置的通用页：只有主题和显示原始数据，Mac 壳里多一组语音权限；名字在元的资料页头上改；聊天里改设置的撤销。
import { test, expect } from './fixture.ts';
import { closeSettings, openSettings, sectionOf } from './shared.ts';

test('通用页：有主题和显示原始数据，名字已搬到资料页，没有别的菜单项', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'general');
  const general = sectionOf(page, 'general');
  await expect(general.getByRole('textbox', { name: '名字', exact: true })).toHaveCount(0);
  await expect(general.getByRole('group', { name: '主题模式' })).toBeVisible();
  await expect(general.getByRole('switch', { name: '显示原始数据' })).toBeVisible();
  await expect(page.locator('#settings .menu-item')).toHaveCount(0);
  // 浏览器里没有 Mac 壳的语音桥，就不画语音权限这组。
  await expect(general.getByRole('region', { name: '语音输入' })).toHaveCount(0);
});

test('通用页的语音输入：麦克风、语音识别两行，没给的点一下当场去要，给了就变成已允许', async ({ page, yuan }) => {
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
  const mic = voice.locator('[data-permission="microphone"]');
  const speech = voice.locator('[data-permission="speech"]');
  await expect(mic).toContainText('麦克风被拒了');
  await expect(speech).toContainText('语音识别没允许');
  await speech.getByRole('button', { name: '允许', exact: true }).click();
  await expect(speech).toContainText('已允许');
  await expect(speech.getByRole('button')).toHaveCount(0);
  await mic.getByRole('button', { name: '打开系统设置', exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { __grants: string[] }).__grants)).toEqual(['speech', 'microphone']);
  // 主人在系统设置里打开后回到元：不用刷新，几秒内自己变。
  await page.evaluate(() => (window as unknown as { webkit: { messageHandlers: { yuanSpeech: { postMessage: (c: unknown) => Promise<unknown> } } } }).webkit.messageHandlers.yuanSpeech.postMessage({ op: 'allow-in-system-settings' }));
  await expect(mic).toContainText('已允许', { timeout: 5000 });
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
  await expect(change).toContainText('汇报方式已改为：仅完成时', { timeout: 20000 });
  await change.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(change).toContainText('已撤销');
  await page.reload();
  await expect(page.locator('ul.set-changes li.set-change')).toContainText('已撤销');
});
