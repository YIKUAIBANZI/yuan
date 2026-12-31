// 第一次用：怎么称呼 → 挑大脑 → 挑工人 → 划条线 → 派第一件活。全新的数据目录，两家 CLI 都是假的。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';

const at = (page: Page, step: string) => page.locator(`.welcome[data-step=${step}]`);
const past = (page: Page) => at(page, 'name').getByRole('button', { name: '继续', exact: true }).click();
const setting = (yuan: { ledger: { db: { prepare: (sql: string) => { pluck: () => { get: (key: string) => unknown } } } } }, key: string) => yuan.ledger.db.prepare('SELECT value FROM settings WHERE key=?').pluck().get(key);

test.describe('两家都登着', () => {
  test.use({ fresh: true, brainScene: { claude: 'three-models', codex: 'normal' } });
  test('点一家就用；工人自动认出来；点一个说法就开工，之后不再出现', async ({ page, yuan }) => {
    await yuan.open(page);
    await at(page, 'name').getByLabel('你的称呼', { exact: true }).fill('小林');
    await past(page);
    await at(page, 'brain').locator('[data-brain=codex]').click();
    expect(setting(yuan, 'owner.name')).toBe('"小林"');
    await expect(at(page, 'workers').locator('[data-worker=codex]')).toBeVisible();
    await expect(at(page, 'workers').getByRole('switch', { name: 'Claude', exact: true })).toBeChecked();
    await expect.poll(() => yuan.ledger.db.prepare("SELECT value FROM settings WHERE key='brain.chain'").pluck().get()).toMatch(/^\["codex"/);
    // 中途关掉再开，接着刚才那一步。
    await page.reload();
    await at(page, 'workers').getByRole('button', { name: '继续', exact: true }).click();
    // 没接走 API 的模型，不问每月花多少；沙盒开关点了就生效。
    const box = at(page, 'limits').getByRole('switch', { name: '在沙盒中执行任务', exact: true });
    await expect(at(page, 'limits').getByRole('group', { name: '每月费用上限' })).toHaveCount(0);
    const was = await box.getAttribute('aria-checked') === 'true';
    await box.click();
    await expect.poll(() => setting(yuan, 'workers.sandbox')).toBe(String(!was));
    await at(page, 'limits').getByRole('button', { name: '继续', exact: true }).click();
    await at(page, 'job').locator('.welcome-row').first().click();
    await expect(page.locator('article.msg-banz')).toHaveCount(1);
    await expect(page.locator('.welcome')).toHaveCount(0);
    await expect(page.locator('article.msg-yuan').first()).toBeVisible({ timeout: 20_000 });
    await page.reload();
    await expect(page.locator('article.msg-banz')).toHaveCount(1);
    await expect(page.locator('.welcome')).toHaveCount(0);
  });
});

test.describe('什么都没装', () => {
  test.use({ fresh: true });
  test('填一个 API：存完自动往下走，元能回话', async ({ page, yuan }) => {
    await yuan.open(page);
    await past(page);
    await at(page, 'brain').getByRole('button', { name: '用 API 密钥', exact: true }).click();
    const form = page.locator('#welcome-model');
    await form.getByLabel('请求地址', { exact: true }).fill(`${yuan.llm.baseUrl}/v1`);
    await form.getByLabel('模型 ID', { exact: true }).fill('demo');
    await form.locator('input[type=password]').fill('fake-e2e-key');
    yuan.llm.plan.push({ text: 'ok' });
    await form.locator('button[type=submit]').click();
    await expect(page.locator('.welcome[data-step=workers], .welcome[data-step=limits]')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.setup-hint')).toHaveCount(0);
    // 要的是刚填的这家，不是次序里排着的别家。
    await expect.poll(() => yuan.ledger.db.prepare("SELECT value FROM settings WHERE key='brain.chain'").pluck().get()).toMatch(/^\["api-/);
    if (await at(page, 'workers').isVisible()) await at(page, 'workers').getByRole('button', { name: '继续', exact: true }).click();
    await at(page, 'limits').getByRole('group', { name: '每月费用上限' }).getByRole('button', { name: '$20', exact: true }).click();
    await expect.poll(() => setting(yuan, 'budget')).toContain('"month_usd":20');
  });
  test('点了跳过就不再出现，留一行配置模型', async ({ page, yuan }) => {
    await yuan.open(page);
    await past(page);
    await at(page, 'brain').getByRole('button', { name: '跳过', exact: true }).click();
    await expect(page.locator('.setup-hint')).toBeVisible();
    await page.reload();
    await expect(page.locator('.setup-hint')).toBeVisible();
    await expect(page.locator('.welcome')).toHaveCount(0);
  });
});

test.describe('开屏时就在打字', () => {
  test.use({ fresh: true });
  // 把引导的那次读扣住，放行前他已经能打字。
  const hold = async (page: Page) => {
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(u => u.pathname === '/api/welcome', async route => {
      if (route.request().method() === 'GET') await gate;
      await route.continue();
    });
    return () => release();
  };
  const composer = (page: Page) => page.getByRole('combobox', { name: '写给元的消息', exact: true });
  const nameField = (page: Page) => at(page, 'name').getByLabel('你的称呼', { exact: true });

  test('打到一半引导出来，不抢走焦点：整句照样发出去', async ({ page, yuan }) => {
    const release = await hold(page);
    await yuan.open(page);
    await composer(page).click();
    await page.keyboard.type('帮我看一下');
    await expect(page.locator('.welcome')).toHaveCount(0);
    release();
    await expect(nameField(page)).toBeVisible();
    await page.keyboard.type('今天的安排');
    await expect(composer(page)).toHaveValue('帮我看一下今天的安排');
    await expect(nameField(page)).toHaveValue('');
    await page.keyboard.press('Enter');
    await expect(page.locator('article.msg-banz')).toHaveCount(1);
    await expect(page.locator('article.msg-banz')).toContainText('帮我看一下今天的安排');
  });

  test('输入框空着时引导出来，焦点落在称呼框', async ({ page, yuan }) => {
    const release = await hold(page);
    await yuan.open(page);
    await composer(page).click();
    await expect(page.locator('.welcome')).toHaveCount(0);
    release();
    await expect(nameField(page)).toBeFocused();
  });
});

test('聊过的人看不到，也不多问 core 一次', async ({ page, yuan }) => {
  const asked: string[] = [];
  page.on('request', r => { if (r.url().includes('/api/welcome')) asked.push(r.url()); });
  await yuan.open(page);
  await expect(page.locator('article.msg-yuan').first()).toBeVisible();
  await expect(page.locator('.welcome')).toHaveCount(0);
  expect(asked).toEqual([]);
});
