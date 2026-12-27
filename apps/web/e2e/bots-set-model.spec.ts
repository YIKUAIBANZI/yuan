// 主人一句话换 bot 的模型：在元的对话里说「让研究员用 Claude」、在 bot 自己的对话里说「你换成 Claude」，资料里「模型」一行当场变。真 core + 假模型 + 假 Claude CLI。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { openConfig } from './shared.ts';

const NAME = '研究员';

const side = (page: Page) => page.locator('nav.side');
const yuanRow = (page: Page) => side(page).locator('button.side-yuan');
const botRow = (page: Page) => side(page).locator('ul.side-zone[data-drop-zone=top] button.side-row[data-conv]').filter({ hasText: NAME });
const log = (page: Page) => page.getByRole('log', { name: '对话' });
const whoMain = (page: Page) => page.locator('button.who-main[aria-controls="workspace"]');
const modelRow = (page: Page) => page.locator('[data-page="bot-model"]');

async function say(page: Page, text: string) {
  await page.locator('form.composer textarea').fill(text);
  await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
}
async function makeBot(page: Page) {
  await side(page).getByRole('button', { name: '旁聊', exact: true }).click({ button: 'right' });
  await page.locator('#side-plus-menu').getByRole('menuitem', { name: '新建 bot', exact: true }).click();
  const card = page.locator('#new-bot');
  // 卡开出来后下一帧才把焦点落到名字上：等它落定再打字，不然后面那格的字会被抢进名字里。
  await expect(card.locator('input[aria-label="名字"]')).toBeFocused();
  await card.locator('input[aria-label="名字"]').fill(NAME);
  await card.getByRole('button', { name: '创建', exact: true }).click();
  await expect(card).toBeHidden();
  await expect(botRow(page)).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('form.composer .composer-line')).toBeVisible();
}
async function openProfile(page: Page) {
  if ((await whoMain(page).getAttribute('aria-pressed')) !== 'true') await whoMain(page).click();
  await openConfig(page);
  await expect(modelRow(page)).toBeVisible();
}

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', brainScene: { claude: 'normal', codex: 'normal' } });

test('1 在元的对话里说「让研究员用 Claude」：元调工具，研究员资料里「模型」一行从跟元变成 Claude，不用刷新', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page);
  await openProfile(page);
  await expect(modelRow(page)).toContainText('跟随元');
  await whoMain(page).click();

  await yuanRow(page).click();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  yuan.llm.plan.push({ toolCalls: [{ name: 'set_bot_model', arguments: { bot: NAME, brain: 'claude' } }] }, { text: '研究员换好了。' });
  await say(page, '让研究员用 Claude');
  await expect(log(page)).toContainText('研究员换好了。');

  await botRow(page).click();
  await expect(botRow(page)).toHaveAttribute('aria-current', 'page');
  await openProfile(page);
  await expect(modelRow(page)).toContainText('Claude');
  await expect(modelRow(page)).not.toContainText('跟随元');
});

test('2 在研究员自己的对话里说「你换成 Claude」：它调工具换的是自己，资料里「模型」一行变成 Claude', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page);
  yuan.llm.plan.push({ toolCalls: [{ name: 'set_bot_model', arguments: { brain: 'claude' } }] }, { text: '我换好了。' });
  await say(page, '你换成 Claude');
  await expect(log(page)).toContainText('我换好了。');

  await openProfile(page);
  await expect(modelRow(page)).toContainText('Claude');
  await expect(modelRow(page)).not.toContainText('跟随元');
});
