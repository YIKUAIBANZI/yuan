// 暂停、继续、换工人、停止：真 core 加假工人，从右栏的右键菜单和行尾的钮走一遍。
import { test, expect } from './fixture.ts';
import { present } from '../../core/test/helpers.ts';

test('右键暂停仍在进行中，行尾继续又跑起来；换工人还是同一张票；停止后进今天、能重新执行', async ({ page, yuan }) => {
  await yuan.open(page);
  const id = await yuan.dispatch(page, '可暂停任务');
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  const item = page.locator(`#workspace [data-panel-item="task:${id}"]`);
  const running = page.locator('#workspace section[data-group="running"]');
  const waiting = page.locator('#workspace section[data-group="waiting"] > h3 .ws-count');
  const menu = page.getByRole('menu', { name: '任务操作' });
  const pick = async (name: string) => { await item.click({ button: 'right' }); await menu.getByRole('menuitem', { name, exact: true }).click(); };
  const round = () => present(yuan.tickets.latest(id));

  await expect.poll(() => round().status).toBe('running');
  const before = await waiting.textContent();

  await pick('暂停');
  await expect(running.locator(`[data-panel-item="task:${id}"]`)).toContainText('已暂停');
  await expect(waiting).toHaveText(present(before));
  await expect.poll(() => round().status).toBe('stopped');

  await item.getByRole('button', { name: '继续', exact: true }).click();
  await expect.poll(() => round().status).toBe('running');
  await expect(item).not.toContainText('已暂停');

  const first = round();
  await item.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: '更换工人', exact: true }).click();
  const choice = page.locator('.task-panel-submenu [data-choice]').first();
  await expect(choice).toBeVisible();
  const worker = present(await choice.getAttribute('data-choice'));
  expect(worker).not.toBe(first.worker);
  await choice.click();
  await expect.poll(() => [round().worker, round().status]).toEqual([worker, 'running']);
  expect(round().ticket_id).toBe(id);
  await expect(running.locator(`[data-panel-item="task:${id}"]`)).toBeVisible();

  await pick('停止任务');
  await expect.poll(() => yuan.tickets.get(id)?.status).toBe('ended');
  const today = page.locator('#workspace section[data-group="today"]');
  // 刚停下的留在外面，不用展开「已完成」就看得见。
  await expect(today.locator(`[data-panel-item="task:${id}"]`)).toBeVisible();
  await item.click({ button: 'right' });
  await expect(menu.getByRole('menuitem', { name: '重新执行', exact: true })).toBeVisible();
});

test('换了工人，菜单淡出时动作变少又变回来：菜单照样收掉，不挡着这一行', async ({ page, yuan }) => {
  await yuan.open(page);
  const id = await yuan.dispatch(page, '淡出时变动作');
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  const item = page.locator(`#workspace [data-panel-item="task:${id}"]`);
  const menu = page.getByRole('menu', { name: '任务操作' });
  const round = () => present(yuan.tickets.latest(id));
  await expect.poll(() => round().status).toBe('running');
  const first = round();
  await item.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: '更换工人', exact: true }).click();
  const choice = page.locator('.task-panel-submenu [data-choice]').first();
  await expect(choice).toBeVisible();
  // 把页面的定时器停住：淡出停在半路，等工人换完再放它走完。
  await page.clock.install(); await page.clock.pauseAt(Date.now() + 60_000);
  await choice.click();
  await expect.poll(() => [round().id !== first.id, round().status]).toEqual([true, 'running']);
  await page.clock.runFor(1000);
  await expect(menu).toHaveCount(0);
});

test('菜单淡出时又在同一行右键：新开的留着，不被上一次的收尾关掉', async ({ page, yuan }) => {
  await yuan.open(page);
  const id = await yuan.dispatch(page, '连着右键');
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  const item = page.locator(`#workspace [data-panel-item="task:${id}"]`);
  const menu = page.getByRole('menu', { name: '任务操作' });
  await item.click({ button: 'right', position: { x: 80, y: 12 } });
  await item.click({ button: 'right', position: { x: 40, y: 12 } });
  await page.waitForTimeout(400);
  await expect(menu).toHaveCount(1);
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
});
