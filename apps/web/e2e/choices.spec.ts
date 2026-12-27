import { test, expect } from './fixture.ts';

// 元问完给两三个答法：气泡里看不到 [[ ]]，下面一排钮，点了就是主人回的那句；主人回了，钮收起。
const ASK = '那不勒斯巡礼攻略写好了，9 个地点按剧情排了顺序。要不要接着查机票和签证？\n[[查机票和签证]] [[先放着]]';

test('答案后面跟着参考来源：还是按钮，来源留在气泡里', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: 'OpenCode 发了 v2.6.7。要不要升？\n\n[[直接帮我升到 2.6.7]] [[细看看这次改了什么]] [[先不升]]\n\n参考来源：\nReleases · GitHub\nhttps://github.com/anomalyco/opencode/releases' });
  await yuan.send(page, 'OpenCode 有新版吗');
  const ask = page.locator('article.msg-yuan').filter({ hasText: '要不要升' });
  await expect(ask.getByRole('group', { name: '选一个回' }).getByRole('button')).toHaveText(['直接帮我升到 2.6.7', '细看看这次改了什么', '先不升'], { timeout: 20000 });
  await expect(ask.locator('.msg-text')).toContainText('参考来源');
  await expect(ask.locator('.msg-text')).not.toContainText('[[');
});

test('答案按钮：只挂在最新一句下面，点了发出原话，回了就收起；刷新不变', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: ASK }, { text: '好，我去查。' });

  await yuan.send(page, '攻略写好了吗');
  const ask = page.locator('article.msg-yuan').filter({ hasText: '那不勒斯巡礼攻略写好了' });
  const buttons = ask.getByRole('group', { name: '选一个回' }).getByRole('button');
  await expect(buttons).toHaveText(['查机票和签证', '先放着'], { timeout: 20000 });
  expect(await ask.locator('.msg-text').first().innerText()).not.toContain('[[');

  await page.reload();
  await expect(buttons).toHaveText(['查机票和签证', '先放着'], { timeout: 20000 });

  await buttons.first().focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('article.msg-banz').filter({ hasText: '查机票和签证' })).toHaveCount(1, { timeout: 20000 });
  await expect(page.getByRole('group', { name: '选一个回' })).toHaveCount(0);
  await expect(page.locator('article.msg-yuan').filter({ hasText: '好，我去查。' })).toHaveCount(1, { timeout: 20000 });
  await expect(page.getByRole('group', { name: '选一个回' })).toHaveCount(0);
});
