// 看板外壳：左栏的元和搜索、右栏两个钮、等你卡、元的大脑、多步计划条、设置大卡的快捷键。
import type { Page } from '@playwright/test';
import { test, expect, seedPlan } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { backToModels, brainNames, closeSettings, duty, openOrder, openTaskDetail, orderRadios, sectionOf, seedDoneTask } from './shared.ts';

const side = (page: Page) => page.locator('nav.side');
const yuanRow = (page: Page) => side(page).locator('button.side-yuan');
const dock = (page: Page, name: string) => side(page).locator(`div.side-dock > button[aria-label="${name}"]`);
const tasksToggle = (page: Page) => page.locator('.chat-head button.head-toggle[aria-label="任务"]');
const workspace = (page: Page) => page.locator('aside#workspace');
const mod = (key: string) => `ControlOrMeta+${key}`;

/** 把三张占位等你卡里的两张办掉，只留「提问」那一张，让等你卡的内容是确定的。 */
const keepOnlyQuestion = (yuan: Yuan) => yuan.ledger.db.prepare("UPDATE inbox_items SET status='resolved' WHERE id IN ('e2e-alert','e2e-approval')").run();

test('左栏：第一行是元，没有工人那一组；⌘1 回元', async ({ page, yuan }) => {
  await yuan.open(page);
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await expect(side(page).locator('[data-worker]')).toHaveCount(0);
  await page.keyboard.press(mod('1'));
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('log', { name: '对话' })).toBeVisible();
});

test('搜索：⌘K 聚焦，打任务名的一部分列出任务，点它右栏打开任务详情', async ({ page, yuan }) => {
  await yuan.open(page);
  await yuan.dispatch(page, '搜索验收任务');
  await page.keyboard.press(mod('k'));
  await expect(page.locator('#side-search')).toBeFocused();
  await page.locator('#side-search').fill('验收任');
  const group = side(page).locator('section.side-group[aria-label=任务]');
  await expect(group.getByRole('option', { name: '搜索验收任务' })).toBeVisible();
  await group.getByRole('option', { name: '搜索验收任务' }).click();
  await expect(workspace(page).locator('.thread-title')).toHaveText('搜索验收任务');
  await page.locator('#side-search').fill('没有这个词zzz');
  await expect(side(page).getByText('没有找到')).toBeVisible();
});

test('右栏任务钮：开面板，再点一下收起', async ({ page, yuan }) => {
  await yuan.open(page);
  await expect(page.locator('.chat-head button.head-toggle[aria-label="Space"]')).toHaveCount(0);
  const toggle = tasksToggle(page);
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(workspace(page).getByRole('heading', { name: '任务', exact: true })).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(workspace(page)).toBeHidden();
  // 设置是大卡，不是右栏面板。
  await side(page).getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.locator('#settings')).toBeVisible();
  await closeSettings(page);
});

test('任务文件：详情里的文档卡点开预览，在预览里说一句进主对话；返回回到任务，刷新后任务详情还在', async ({ page, yuan }) => {
  const id = seedDoneTask(yuan, '整理外壳', [['out-shell', '外壳验收.md', '# 外壳验收\n正文']]);
  await yuan.open(page);
  await openTaskDetail(page, id);
  const row = workspace(page).locator('button.doc-card[data-row-file=out-shell]');
  await expect(row).toContainText('外壳验收.md');
  await row.click();
  const preview = page.locator('section.file-preview[aria-label="外壳验收.md"]');
  await expect(preview).toBeVisible();
  yuan.llm.plan.push({ text: '看到了' });
  await preview.getByLabel('对这份产出说一句').fill('这份再精简一点');
  await page.keyboard.press('Enter');
  await expect(page.locator('article.msg-banz').filter({ hasText: '这份再精简一点' })).toBeVisible();
  await expect(page.locator('article.msg-banz').filter({ hasText: '外壳验收.md' })).toBeVisible();
  await preview.getByRole('button', { name: '返回' }).click();
  await expect(row).toBeVisible();
  await page.reload();
  await expect(row).toBeVisible();
});

test('左栏底部：额度和设置，没有「发现」；任务钮在对话头', async ({ page, yuan }) => {
  await yuan.open(page);
  const buttons = side(page).locator('div.side-dock > button');
  await expect(buttons).toHaveCount(2);
  await expect(buttons.first()).toHaveAccessibleName('额度');
  await expect(buttons.last()).toHaveAccessibleName('设置');
  await expect(tasksToggle(page)).toBeVisible();
  await expect(dock(page, '发现')).toHaveCount(0);
});

test('等你卡：有待答的问题时贴在输入框上方，在卡上答完卡就没了', async ({ page, yuan }) => {
  keepOnlyQuestion(yuan);
  await yuan.open(page);
  const card = page.locator('section.waiting-card[aria-label=待处理]');
  await expect(card).toBeVisible();
  await expect(card).toContainText('排序样本：要不要保留旧接口？');
  // 占位问题卡后面没有真在等答的任务，「回答」会被核心拒；这里用卡上的「已处理」办掉。
  await card.getByRole('textbox', { name: '回答' }).fill('保留');
  await expect(card.getByRole('button', { name: '发送' })).toBeVisible();
  await card.getByRole('button', { name: '已处理' }).click();
  await expect(card).toHaveCount(0);
});

test.describe('元的大脑', () => {
  test.use({ brainScene: { claude: 'normal', codex: 'normal' } });

  test('大脑页点另一家，它排到最前，模型页「大脑」那行的字跟着变，提供方次序不动', async ({ page, yuan }) => {
    await yuan.open(page);
    await openOrder(page);
    const before = (await duty(page, '大脑').locator('.brain-duty').textContent()) ?? '';
    await orderRadios(page).getByRole('radio', { name: 'Claude', exact: true }).click();
    await backToModels(page);
    await expect(duty(page, '大脑').locator('.brain-duty')).not.toHaveText(before);
    await expect(duty(page, '大脑').locator('.brain-duty')).toContainText('Claude');
    await expect(brainNames(page).first()).toHaveText('DeepSeek');
    await closeSettings(page);
  });
});

test('多步计划：右栏任务面板「进行中」里有清单行（步数），点进去看每一步的状态；对话头下面没有进度卡', async ({ page, yuan }) => {
  // 直接往账本里写一份五步计划（两步完成、一步在做、两步没开始），不经模型。
  seedPlan(yuan.ledger, '外壳验收计划', ['passed', 'passed', 'running', 'pending', 'pending']);
  await yuan.open(page);
  await expect(page.locator('.progress, .progress-wrap')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '查看进度' })).toHaveCount(0);
  const toggle = tasksToggle(page);
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const row = workspace(page).locator('button[data-row-plan]').filter({ hasText: '外壳验收计划' });
  await expect(row).toBeVisible();
  await expect(row.locator('.ws-row-sub')).toContainText('2/5 步完成');
  await row.click();
  const plan = workspace(page).locator('section.plan-page[aria-label=外壳验收计划]');
  await expect(plan).toBeVisible();
  const steps = plan.locator('li.plan-step');
  await expect(steps).toHaveCount(5);
  expect(await steps.evaluateAll(items => items.map(i => i.getAttribute('data-status')))).toEqual(['passed', 'passed', 'running', 'pending', 'pending']);
  await expect(plan.locator('.progress-count')).toContainText('2/5');
  await plan.getByRole('button', { name: '返回任务列表' }).click();
  await expect(plan).toHaveCount(0);
});

test('设置大卡：⌘, 打开，Esc 关上，再开还在上次的分区', async ({ page, yuan }) => {
  await yuan.open(page);
  const dialog = page.locator('#settings');
  await page.keyboard.press(mod(','));
  await expect(dialog).toBeVisible();
  await dialog.locator('.settings-tab', { hasText: /^渠道$/ }).click();
  await expect(sectionOf(page, 'channels')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.waitForTimeout(300);
  await page.keyboard.press(mod(','));
  await expect(dialog).toBeVisible();
  await expect(sectionOf(page, 'channels')).toBeVisible();
});

test('Mac 壳里整个看板推不歪：里面没有能被悄悄横着滚走的地方，左栏头像不会被切', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.evaluate(() => { document.documentElement.setAttribute('data-mac-lights', ''); document.documentElement.setAttribute('data-mac-vibrant', ''); });
  await expect(page.locator('main.board')).toHaveAttribute('data-side', 'open');
  // 拖选文字到窗口右边、焦点落到窗外，浏览器都会去滚 overflow: hidden 的盒子；直接滚一把，等于把这些都试了。
  const moved = await page.evaluate(() => {
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('html, body, #root, main.board, .side, .board-chat, .workspace')) {
      el.scrollLeft = 9999;
      if (el.scrollLeft !== 0) out.push(`${el.tagName}.${el.className} 滚了 ${el.scrollLeft}`);
    }
    return out;
  });
  expect(moved).toEqual([]);
  expect(await page.locator('nav.side').evaluate(n => n.getBoundingClientRect().left)).toBe(0);
});
