// bot 单独挑大脑（q573）：资料里「模型」一行进去挑；挑了的 bot 那一轮先问挑的那家。
// 真 core + 假模型；两家 CLI 是假的（core/test/fakes），Claude 有两个型号、假模型有 low/high 两档，Codex 只有一个型号。
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { openConfig } from './shared.ts';

const SHOTS = join(homedir(), 'runs/yuan/1204-bots/shots');
const NAME = '记账员';

const side = (page: Page) => page.locator('nav.side');
const yuanRow = (page: Page) => side(page).locator('button.side-yuan');
const botRow = (page: Page, name: string) => side(page).locator('ul.side-zone[data-drop-zone=top] button.side-row[data-conv]').filter({ hasText: name });
const log = (page: Page) => page.getByRole('log', { name: '对话' });
const whoMain = (page: Page) => page.locator('button.who-main[aria-controls="workspace"]');
const modelRow = (page: Page) => page.locator('[data-page="bot-model"]');
const back = (page: Page) => page.getByRole('button', { name: '返回资料', exact: true });
const radios = (page: Page, name: '模型' | '型号' | '档位') => page.getByRole('radiogroup', { name, exact: true });
const checked = (l: ReturnType<Page['locator']>) => expect(l).toHaveAttribute('aria-checked', 'true');

async function shot(page: Page, name: string, scheme: 'light' | 'dark' = 'light') {
  mkdirSync(SHOTS, { recursive: true });
  await page.emulateMedia({ colorScheme: scheme });
  await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(SHOTS, `${name}${scheme === 'dark' ? '-暗' : ''}.png`) });
  await page.emulateMedia({ colorScheme: 'light' });
}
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
  await expect(botRow(page, NAME)).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('form.composer .composer-line')).toBeVisible();
}
const bots = (page: Page) => page.evaluate(async () => (await (await fetch('/api/bots')).json()) as unknown);
const stored = async (page: Page) => {
  const all = await bots(page) as { bots?: { name: string; brain: unknown }[] } | { name: string; brain: unknown }[];
  const list = Array.isArray(all) ? all : all.bots ?? [];
  return list.find(b => b.name === NAME)?.brain ?? null;
};
async function openProfile(page: Page) {
  if ((await whoMain(page).getAttribute('aria-pressed')) !== 'true') await whoMain(page).click();
  if (!(await modelRow(page).isVisible()) && (await back(page).isVisible())) await back(page).click();
  await openConfig(page);
  await expect(modelRow(page)).toBeVisible();
}
/** 资料 → 「模型」子页里挑哪一家，回到资料，再收起资料回对话。 */
async function chooseBrain(page: Page, name: RegExp) {
  await openProfile(page);
  await modelRow(page).click();
  await radios(page, '模型').getByRole('radio', { name }).click();
  await checked(radios(page, '模型').getByRole('radio', { name }));
  await back(page).click();
  await expect(modelRow(page)).toContainText(name.source.replace('^', ''));
  await whoMain(page).click();
}

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', brainScene: { claude: 'normal', codex: 'normal' } });

test('1 新建的 bot 写「跟元」，对话输入框上没有模型胶囊；挑另一家后刷新还在、资料「模型」一行跟着（整条走真 core）', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page);
  await expect(page.locator('form.composer .capsule')).toHaveCount(0);
  await openProfile(page);
  await expect(modelRow(page)).toContainText('跟随元');
  await shot(page, '33-资料-跟元');
  await modelRow(page).click();
  await checked(radios(page, '模型').getByRole('radio', { name: /^跟随元/ }));
  await expect(radios(page, '模型').getByRole('radio', { name: /^跟随元/ })).toContainText('DeepSeek');
  await expect(radios(page, '型号')).toHaveCount(0);
  await shot(page, '34-子页-跟元');
  await shot(page, '34-子页-跟元', 'dark');
  await radios(page, '模型').getByRole('radio', { name: /^Claude/ }).click();
  await checked(radios(page, '模型').getByRole('radio', { name: /^Claude/ }));
  await shot(page, '35-挑了一家');
  expect(await stored(page)).toMatchObject({ brain: 'claude' });

  await page.reload();
  expect(await stored(page)).toMatchObject({ brain: 'claude' });
  await openProfile(page);
  await expect(modelRow(page)).toContainText('Claude · 假模型');
  await shot(page, '36-资料-模型一行');
});

test('2 资料「模型」子页：三组单选每点一次勾跟着变，回到资料那一行一致、刷新还在；点「跟元」型号档位消失', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page);
  await openProfile(page);
  await expect(modelRow(page)).toContainText('跟随元');
  await modelRow(page).click();
  const brains = radios(page, '模型');
  await expect(brains).toBeVisible();
  await checked(brains.getByRole('radio', { name: /^跟随元/ }));
  await expect(radios(page, '型号')).toHaveCount(0);
  await expect(radios(page, '档位')).toHaveCount(0);

  await brains.getByRole('radio', { name: /^Claude/ }).click();
  await checked(brains.getByRole('radio', { name: /^Claude/ }));
  await expect(brains.getByRole('radio', { name: /^跟随元/ })).toHaveAttribute('aria-checked', 'false');
  await checked(radios(page, '型号').getByRole('radio', { name: /^默认/ }));
  await expect(radios(page, '档位').getByRole('radio')).toHaveText(['low', 'high']);
  await shot(page, '37-子页');
  await shot(page, '37-子页', 'dark');

  await radios(page, '型号').getByRole('radio', { name: '简单', exact: true }).click();
  await checked(radios(page, '型号').getByRole('radio', { name: '简单', exact: true }));
  await expect(radios(page, '档位')).toHaveCount(0);
  await radios(page, '型号').getByRole('radio', { name: /^假模型/ }).click();
  await checked(radios(page, '型号').getByRole('radio', { name: /^假模型/ }));
  await radios(page, '档位').getByRole('radio', { name: 'high', exact: true }).click();
  await checked(radios(page, '档位').getByRole('radio', { name: 'high', exact: true }));
  await expect(page.locator('.thread-body p.form-error[role=alert]')).toHaveCount(0);

  await back(page).click();
  await expect(modelRow(page)).toContainText('Claude · 假模型');
  expect(await stored(page)).toEqual({ brain: 'claude', model: 'fake-model', effort: 'high' });

  await page.reload();
  await openProfile(page);
  await expect(modelRow(page)).toContainText('Claude · 假模型');
  await modelRow(page).click();
  await checked(radios(page, '档位').getByRole('radio', { name: 'high', exact: true }));
  await brains.getByRole('radio', { name: /^跟随元/ }).click();
  await checked(brains.getByRole('radio', { name: /^跟随元/ }));
  await expect(radios(page, '型号')).toHaveCount(0);
  await expect(radios(page, '档位')).toHaveCount(0);
  await back(page).click();
  await expect(modelRow(page)).toContainText('跟随元');
  expect(await stored(page)).toBeNull();
});

test('3 挑了 Claude 的 bot 那一轮 Claude 答；元的对话仍是 DeepSeek 答', async ({ page, yuan }) => {
  await yuan.open(page);
  await makeBot(page);
  await chooseBrain(page, /^Claude/);

  const before = yuan.llm.requests.length;
  await say(page, '记一笔午饭');
  // 假 Claude 固定回「你好，Banz。收到。」；元那家 DeepSeek 的话由 llm.plan 定。
  await expect(log(page)).toContainText('收到。');
  expect(yuan.llm.requests.length).toBe(before);

  yuan.llm.plan.push({ text: '元这边的回话' });
  await yuanRow(page).click();
  await expect(yuanRow(page)).toHaveAttribute('aria-current', 'page');
  await say(page, '随便聊聊');
  await expect(log(page)).toContainText('元这边的回话');
  await expect(log(page)).not.toContainText('Banz。收到。', { timeout: 1000 });
  expect(yuan.llm.requests.length).toBeGreaterThan(before);
});
