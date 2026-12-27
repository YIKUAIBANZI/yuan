// 模型页：添加页里一键连接 Hermes / Pi（一家一家或全部）、大脑页里拖着排先后、每家自己的设置页、断开再连、重新检查。
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect, createGate } from './fixture.ts';
import { addPage, backToModels, brainNames, closeSettings, connectFound, openAdd, openModels, openOrder, openSettings, orderNames, orderPage, orderRadios, otherNames, sectionOf, shotTo, toFront } from './shared.ts';

const SHOTS = join(homedir(), 'yuan-v1', 'models');
const names = (page: Page) => brainNames(page);
const row = (page: Page, id: string) => page.locator(`#settings .brain-row[data-brain=${id}]`);
const lastReply = (page: Page) => page.locator('article.msg-yuan div.msg-text[data-message-text]').last();
/** 模型页 → 添加页里连上一家，落到它的页后退回模型页。 */
async function connect(page: Page, id: string, label: string) {
  await openAdd(page);
  await connectFound(page, id, label);
  await backToModels(page);
}
const tile = (page: Page, id: string) => addPage(page).locator(`[data-found=${id}]`);

const modelsPage = openModels;
const back = backToModels;
const ranked = (page: Page, id: string) => orderPage(page).locator(`.brain-row[data-brain=${id}]`);
/** 大脑页里真拖：按住那一行，分几步挪到目标行的位置；hold 时停在半路不松手。 */
async function drag(page: Page, from: string, to: string, hold = false) {
  const a = await ranked(page, from).boundingBox(); const b = await ranked(page, to).boundingBox();
  if (!a || !b) throw new Error('要拖的行不在页面上');
  const x = a.x + a.width / 2;
  await page.mouse.move(x, a.y + a.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(x, a.y + a.height / 2 + ((b.y - a.y) * i) / 8);
  if (!hold) await page.mouse.up();
}

test('一键连接：添加页里有 Hermes 和 Pi；连上排在最后，排到第一就答话；刷新还在', async ({ page, yuan }) => {
  await yuan.open(page);
  await modelsPage(page);
  await openAdd(page);
  await expect(tile(page, 'hermes')).toHaveCount(1);
  await expect(tile(page, 'pi')).toHaveCount(1);
  await shotTo(SHOTS, page, '06-添加页');
  await back(page);

  await connect(page, 'hermes', 'Hermes');
  await expect(names(page).last()).toHaveText('Hermes');
  await expect(row(page, 'hermes').locator('.brain-via')).toHaveText('ACP');
  await openAdd(page);
  await expect(tile(page, 'hermes')).toHaveCount(0);
  await expect(tile(page, 'pi')).toHaveCount(1);
  await back(page);
  await shotTo(SHOTS, page, '07-连上 Hermes');

  await toFront(page, 'Hermes');
  await closeSettings(page);
  await yuan.send(page, '在吗');
  await expect(lastReply(page)).toHaveText('你好，Banz。');
  await expect(page.locator('.msg-brain')).toHaveCount(0);
  await page.reload();
  await openOrder(page);
  await expect(orderNames(page).first()).toHaveText('Hermes');
  await back(page);

  await connect(page, 'pi', 'Pi');
  await expect(names(page).last()).toHaveText('Pi');
  await expect(row(page, 'pi').locator('.brain-via')).toHaveText('原生');
  await openAdd(page);
  await expect(tile(page, 'pi')).toHaveCount(0);
  await back(page);
  await toFront(page, 'Pi');
  await closeSettings(page);
  await yuan.send(page, '再问一句');
  await expect(lastReply(page)).toHaveText('你好，Banz。');
  await expect(page.locator('.msg-brain')).toHaveCount(0);
});

test('全部连接：扫到的几家一次连上，排在最后；添加页里不再有它们', async ({ page, yuan }) => {
  await yuan.open(page);
  await modelsPage(page);
  await openAdd(page);
  const all = addPage(page).getByRole('button', { name: '全部连接', exact: true });
  await expect(all).toBeVisible();
  await all.click();
  await expect(names(page)).toHaveCount(3);
  await expect(names(page).first()).toHaveText('DeepSeek');
  expect((await names(page).allTextContents()).slice(1).sort()).toEqual(['Hermes', 'Pi']);
  await openAdd(page);
  await expect(addPage(page).locator('[data-found]')).toHaveCount(0);
  await expect(all).toHaveCount(0);
  await back(page);
  await expect(row(page, 'hermes').locator('.brain-via')).toHaveText('ACP');
  await expect(row(page, 'pi').locator('.brain-via')).toHaveText('原生');
});

test('大脑页：加上、移出、拖着排、Alt+↑↓ 挪、点一行设成大脑；模型页的提供方次序不跟着变，刷新还在', async ({ page, yuan }) => {
  await yuan.open(page);
  await modelsPage(page);
  await connect(page, 'hermes', 'Hermes');
  await connect(page, 'pi', 'Pi');
  await expect(names(page)).toHaveText(['DeepSeek', 'Hermes', 'Pi']);
  // 模型页的提供方不能拖：没有序号和把手。
  await expect(page.locator('#settings section[aria-label="提供方"] .brain-index')).toHaveCount(0);

  // 新连上的不自动当大脑：在「其他提供方」里，点一下加到最后。
  await openOrder(page);
  await expect(orderNames(page)).toHaveText(['DeepSeek']);
  await expect(otherNames(page)).toHaveText(['Hermes', 'Pi']);
  // 只剩一家时没有移出。
  await expect(orderPage(page).getByRole('button', { name: '移出 DeepSeek', exact: true })).toHaveCount(0);
  await orderPage(page).getByRole('button', { name: '添加 Hermes', exact: true }).click();
  await orderPage(page).getByRole('button', { name: '添加 Pi', exact: true }).click();
  await expect(orderNames(page)).toHaveText(['DeepSeek', 'Hermes', 'Pi']);
  await expect(otherNames(page)).toHaveCount(0);

  const radio = (label: string) => orderRadios(page).getByRole('radio', { name: label, exact: true });
  await expect(radio('DeepSeek')).toHaveAttribute('aria-checked', 'true');
  await expect(radio('Hermes')).toHaveAttribute('aria-checked', 'false');
  await drag(page, 'hermes', 'deepseek', true);
  await shotTo(SHOTS, page, '08-拖到一半');
  await page.mouse.up();
  await expect(orderNames(page)).toHaveText(['Hermes', 'DeepSeek', 'Pi']);
  await expect(radio('Hermes')).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('[data-brain-page]')).toHaveCount(0);

  // 拖回去：松手那一下的点击被吞掉，不会顺手又把它点回第一。
  await drag(page, 'hermes', 'pi');
  await expect(orderNames(page)).toHaveText(['DeepSeek', 'Pi', 'Hermes']);

  await radio('Hermes').focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect(orderNames(page)).toHaveText(['DeepSeek', 'Hermes', 'Pi']);

  // 点已经是第一的那行什么都不变。
  await radio('DeepSeek').click();
  await expect(orderNames(page)).toHaveText(['DeepSeek', 'Hermes', 'Pi']);
  await radio('Hermes').click();
  await expect(orderNames(page)).toHaveText(['Hermes', 'DeepSeek', 'Pi']);

  // 移出：回到「其他提供方」，仍连着。
  await orderPage(page).getByRole('button', { name: '移出 Pi', exact: true }).click();
  await expect(orderNames(page)).toHaveText(['Hermes', 'DeepSeek']);
  await expect(otherNames(page)).toHaveText(['Pi']);
  await back(page);
  await expect(names(page)).toHaveText(['DeepSeek', 'Hermes', 'Pi']);
  await page.reload();
  await openOrder(page);
  await expect(orderNames(page)).toHaveText(['Hermes', 'DeepSeek']);
  await expect(otherNames(page)).toHaveText(['Pi']);
});

test.describe('每家的设置页', () => {
  test.use({ brainScene: { claude: 'normal', codex: 'normal' } });

  test('换档位回列表看得到；连接方式选 ACP 刷新还在，再选回自动', async ({ page, yuan }) => {
    await yuan.open(page);
    await modelsPage(page);
    await row(page, 'claude').locator('button.prov-main').click();
    const own = page.locator('[data-brain-page=claude]');
    await own.getByRole('group', { name: '思考档位' }).getByRole('button', { name: 'high' }).click();
    await shotTo(SHOTS, page, '09-设置页');
    await back(page);
    await expect(row(page, 'claude').locator('.prov-status')).toContainText('假模型 · high');

    await row(page, 'claude').locator('button.prov-main').click();
    const acp = own.getByRole('group', { name: '连接方式' }).getByRole('button', { name: 'ACP', exact: true });
    const auto = own.getByRole('group', { name: '连接方式' }).getByRole('button', { name: '自动', exact: true });
    await acp.click();
    await expect(acp).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await modelsPage(page);
    await row(page, 'claude').locator('button.prov-main').click();
    await expect(own).toBeVisible();
    await expect(acp).toHaveAttribute('aria-pressed', 'true');
    await auto.click();
    await expect(auto).toHaveAttribute('aria-pressed', 'true');
    await expect(acp).toHaveAttribute('aria-pressed', 'false');
  });

  test('core 不肯断开时留在这一页，把原因写在按钮旁边', async ({ page, yuan }) => {
    await yuan.open(page);
    await modelsPage(page);
    // core 现在什么情况回 409 还没定，这里直接让那一下回 409，看界面怎么接。
    await page.route('**/api/brain/agents/claude', route => route.request().method() === 'DELETE'
      ? route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: '它手上还有活' }) })
      : route.fallback());
    await row(page, 'claude').locator('button.prov-main').click();
    const own = page.locator('[data-brain-page=claude]');
    await own.getByRole('button', { name: '断开', exact: true }).click();
    await expect(own.getByRole('alert')).toHaveText('它手上还有活');
    await expect(own.getByRole('button', { name: '断开', exact: true })).toBeEnabled();
    await back(page);
    await expect(names(page)).toHaveText(['DeepSeek', 'Claude', 'Codex']);
  });

  test('Claude 也能断开，断开后列表里没有它', async ({ page, yuan }) => {
    await yuan.open(page);
    await modelsPage(page);
    await row(page, 'claude').locator('button.prov-main').click();
    await page.locator('[data-brain-page=claude]').getByRole('button', { name: '断开', exact: true }).click();
    await expect(names(page)).toHaveText(['DeepSeek', 'Codex']);
    await expect(row(page, 'claude')).toHaveCount(0);
  });
});

test('断开 Hermes 回模型页，添加页里又有；它排第一时下一家接着答', async ({ page, yuan }) => {
  await yuan.open(page);
  await modelsPage(page);
  await connect(page, 'hermes', 'Hermes');
  await toFront(page, 'Hermes');
  await row(page, 'hermes').locator('button.prov-main').click();
  await page.locator('[data-brain-page=hermes]').getByRole('button', { name: '断开', exact: true }).click();
  await expect(names(page)).toHaveText(['DeepSeek']);
  await openAdd(page);
  await expect(tile(page, 'hermes')).toHaveCount(1);
  await expect(tile(page, 'pi')).toHaveCount(1);
  await back(page);

  yuan.llm.plan.push({ text: '接着答' });
  await closeSettings(page);
  await yuan.send(page, '在吗');
  await expect(lastReply(page)).toHaveText('接着答');
});

test('重新检查：点完能再点，提供方和添加页里扫到的都在', async ({ page, yuan }) => {
  await yuan.open(page);
  await modelsPage(page);
  const recheck = page.getByRole('button', { name: '重新检查', exact: true });
  await recheck.click();
  await expect(recheck).toBeEnabled();
  await expect(names(page).first()).toHaveText('DeepSeek');
  await openAdd(page);
  await expect(tile(page, 'hermes')).toHaveCount(1);
  await expect(tile(page, 'pi')).toHaveCount(1);
});

test('页面还开着时那一家被断开：自己退回模型页，不留空白', async ({ page, yuan }) => {
  await yuan.open(page);
  await modelsPage(page);
  await connect(page, 'hermes', 'Hermes');
  await row(page, 'hermes').locator('button.prov-main').click();
  await expect(page.locator('[data-brain-page=hermes]')).toBeVisible();
  const status = await page.evaluate(async () => (await fetch('/api/brain/agents/hermes', { method: 'DELETE', headers: { 'Content-Type': 'application/json' } })).status);
  expect(status).toBeLessThan(300);
  await expect(page.locator('[data-brain-page]')).toHaveCount(0);
  await expect(names(page)).toHaveText(['DeepSeek']);
});

// 工人表：模型页连着、没停用的提供方。
const workerNames = (page: Page) => page.evaluate(async () => ((await (await fetch('/api/workers')).json()) as { workers: { name: string }[] }).workers.map(w => w.name));
const running = (page: Page, name: string) => page.evaluate(async (n) => ((await (await fetch('/api/workers')).json()) as { workers: { name: string; running: number }[] }).workers.find(w => w.name === n)?.running ?? 0, name);

test('连上的第三方 agent 马上成了工人，不用刷新；断开就没了', async ({ page, yuan }) => {
  await yuan.open(page);
  expect(await workerNames(page)).not.toContain('hermes');
  await modelsPage(page);
  await connect(page, 'hermes', 'Hermes');
  await expect(names(page).last()).toHaveText('Hermes');
  expect(await workerNames(page)).toContain('hermes');
  expect(await workerNames(page)).not.toContain('pi');

  await row(page, 'hermes').locator('button.prov-main').click();
  await page.locator('[data-brain-page=hermes]').getByRole('button', { name: '断开', exact: true }).click();
  await expect(names(page)).toHaveText(['DeepSeek']);
  expect(await workerNames(page)).not.toContain('hermes');
});

test('全部连接：扫到的第三方一起成了工人（Pi 没有 ACP，不进）', async ({ page, yuan }) => {
  await yuan.open(page);
  await modelsPage(page);
  await openAdd(page);
  await addPage(page).getByRole('button', { name: '全部连接', exact: true }).click();
  await expect(names(page)).toHaveCount(3);
  expect(await workerNames(page)).toContain('hermes');
  expect(await workerNames(page)).not.toContain('pi');
});

test('工人手上有活时断开：留在这一页，写着它手上还有活，仍在提供方里', async ({ page, yuan }) => {
  await yuan.open(page);
  // 第三方 agent 只在放开档开工：先在权限里把沙盒关掉。
  await openSettings(page, 'access');
  await sectionOf(page, 'access').locator('#access-sandbox').click();
  await expect(sectionOf(page, 'access').locator('#access-sandbox')).toHaveAttribute('aria-checked', 'false');
  await modelsPage(page);
  await connect(page, 'hermes', 'Hermes');
  expect(await workerNames(page)).toContain('hermes');
  await closeSettings(page);

  const gate = createGate();
  yuan.llm.plan.push({ toolCalls: [{ name: 'dispatch_task', arguments: { title: '占着手', goal: '本地替身验收', repo: yuan.repo, worker: 'hermes' } }], pauseAfterChars: 1, text: '记', gate }, { text: '任务已经记下' });
  await yuan.send(page, '派任务 占着手');
  gate.release();
  await expect.poll(() => running(page, 'hermes'), { timeout: 20000 }).toBe(1);
  await modelsPage(page);
  await row(page, 'hermes').locator('button.prov-main').click();
  const own = page.locator('[data-brain-page=hermes]');
  await own.getByRole('button', { name: '断开', exact: true }).click();
  await expect(own.getByRole('alert')).toHaveText('它手上还有活');
  await expect(own.getByRole('button', { name: '断开', exact: true })).toBeEnabled();
  await back(page);
  await expect(names(page)).toHaveText(['DeepSeek', 'Hermes']);
  expect(await workerNames(page)).toContain('hermes');
});
