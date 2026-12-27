// 元照别人写的存技能：话下面一张卡，点「学」才生效，卡收成一行，技能出现在设置「技能 → 在用」。真 core + 假模型。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { closeSettings, openSettings, sectionOf } from './shared.ts';

const URL = 'https://example.test/post/42';
const NAME = '拆解选题';
const log = (page: Page) => page.getByRole('log', { name: '对话' });
const card = (page: Page, state?: string) => log(page).locator(`article[data-skill-card]${state ? `[data-state="${state}"]` : ''}`);

test.use({ viewport: { width: 1440, height: 900 } });

test('照文章存的技能：卡上有正文和出处；点「学」卡收成一行，技能出现在设置的在用里；刷新还在', async ({ page, yuan }) => {
  yuan.llm.plan.push(
    { toolCalls: [{ name: 'bash', arguments: { command: `echo ${URL}` } }] },
    { toolCalls: [{ name: 'propose_skill', arguments: { name: NAME, description: '把一篇选题文章拆成步骤', body: '1. 先看标题怎么起\n2. 再看开头三句', from: URL } }] },
    { text: '我照这篇存了个技能，你看看。' },
  );
  await yuan.open(page);
  // 这里不测沙盒，先关掉：Linux 的沙盒不许读家目录，CI 的仓库就在家目录里，它自己的辅助程序也读不到。
  await openSettings(page, 'access');
  await sectionOf(page, 'access').locator('#access-sandbox').click();
  await expect(sectionOf(page, 'access').locator('#access-sandbox')).toHaveAttribute('aria-checked', 'false');
  await closeSettings(page);
  await yuan.send(page, `照 ${URL} 存成技能`);
  await expect(log(page)).toContainText('你看看');
  const open = card(page, 'open');
  await expect(open).toHaveCount(1);
  await expect(open.getByRole('heading', { name: NAME })).toBeVisible();
  await expect(open).toContainText('先看标题怎么起');
  await expect(open.getByRole('link', { name: URL })).toBeVisible();
  await expect(open.getByRole('button')).toHaveText(['忽略', '启用']);

  await open.getByRole('button', { name: '启用', exact: true }).click();
  const done = card(page, 'learned');
  await expect(done).toHaveCount(1);
  await expect(done).toContainText(`已启用技能「${NAME}」`);
  await expect(done.getByRole('button')).toHaveCount(0);

  await openSettings(page, 'skills');
  await expect(sectionOf(page, 'skills').locator(`li.skill-item[data-skill="${NAME}"]`)).toHaveCount(1);

  await page.reload();
  await expect(card(page, 'learned')).toHaveCount(1);
});
