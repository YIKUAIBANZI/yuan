// 前台大脑在看板上的样子：设置 → 模型 → 大脑页里排先后次序、提供方里点一行换这家的模型和档位，降级后的小标和记录，CLI 要权限时的审批卡。
// 两家 CLI 都是假的（core/test/fakes），不起本机真的 claude/codex，不吃订阅额度。
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { addPage, backToModels, brainNames, closeSettings, connectFound, dropHere, duty, openAdd, openModels, openOrder, orderNames, orderPage, shotTo, toFront } from './shared.ts';

const SHOTS = join(homedir(), 'yuan-v1', 'brain');
const lastReply = (page: Page) => page.locator('article.msg-yuan div.msg-text[data-message-text]').last();
const names = (page: Page) => brainNames(page);
const row = (page: Page, id: string) => page.locator(`#settings .brain-row[data-brain=${id}]`);

const tile = (page: Page, id: string) => addPage(page).locator(`[data-found=${id}]`);
const models = openModels;

test.describe('两家都登着', () => {
  test.use({ brainScene: { claude: 'normal', codex: 'normal' } });

  test('模型页：默认 DeepSeek 在前；进 Claude 那页换模型和档位；排到第一后回话走 Claude；刷新还在', async ({ page, yuan }) => {
    await yuan.open(page);
    await models(page);
    await expect(names(page)).toHaveText(['DeepSeek', 'Claude', 'Codex']);
    // DeepSeek 也是一行按钮，点进去只有断开。
    await expect(row(page, 'deepseek').locator('button.prov-main')).toHaveCount(1);
    // 假 Claude 不报默认档：没选过就不写档位，交给 CLI 自己。
    await expect(row(page, 'claude').locator('.prov-status')).toContainText('假模型');

    // 模型和档位在 Claude 自己那页里换，换了立刻生效。
    await row(page, 'claude').locator('button.prov-main').click();
    const own = page.locator('[data-brain-page=claude]');
    const radios = own.getByRole('radiogroup', { name: '模型' }).getByRole('radio');
    const effort = own.getByRole('group', { name: '思考档位' });
    await expect(radios).toHaveText([/^假模型/, /^简单/]);
    await expect(radios.first()).toHaveAttribute('aria-checked', 'true');
    await shotTo(SHOTS, page, '01-这一家的页');
    await effort.getByRole('button', { name: 'high' }).click();
    await expect(effort.getByRole('button', { name: 'high' })).toHaveAttribute('aria-pressed', 'true');
    // 没有档位的模型：不画档位。
    await radios.nth(1).click();
    await expect(effort).toHaveCount(0);
    await radios.first().click();
    await effort.getByRole('button', { name: 'low' }).click();
    await expect(effort.getByRole('button', { name: 'low' })).toHaveAttribute('aria-pressed', 'true');
    await backToModels(page);
    await expect(row(page, 'claude').locator('.prov-status')).toContainText('假模型 · low');

    await expect(duty(page, '大脑').locator('.brain-duty')).toHaveText(/^DeepSeek · /);
    await toFront(page, 'Claude');
    // 换大脑不动提供方的次序。
    await expect(names(page)).toHaveText(['DeepSeek', 'Claude', 'Codex']);
    await expect(duty(page, '大脑').locator('.brain-duty')).toHaveText('Claude · 假模型 · low');
    await shotTo(SHOTS, page, '02-先后次序');
    await closeSettings(page);
    await yuan.send(page, '在吗');
    await expect(lastReply(page)).toContainText('收到');
    await expect(page.locator('.msg-brain')).toHaveCount(0);
    expect(yuan.ledger.db.prepare("SELECT model, effort FROM brain_picks WHERE brain='claude'").get()).toEqual({ model: 'fake-model', effort: 'low' });

    await page.reload();
    await models(page);
    await expect(names(page)).toHaveText(['DeepSeek', 'Claude', 'Codex']);
    await expect(duty(page, '大脑').locator('.brain-duty')).toHaveText('Claude · 假模型 · low');
  });

  test('当大脑专门挑：大脑页挑了，分工跟着变、提供方那行不动；点「默认」回去；再挑也不动这家自己的默认', async ({ page, yuan }) => {
    const ownPick = () => yuan.ledger.db.prepare("SELECT model, effort FROM brain_picks WHERE brain='claude'").get();
    await yuan.open(page);
    await toFront(page, 'Claude');
    const before = ownPick();
    await openOrder(page);
    const own = orderPage(page).getByRole('region', { name: 'Claude', exact: true });
    await expect(own.getByRole('heading')).toHaveText('Claude');
    const radios = own.getByRole('radiogroup', { name: '模型' }).getByRole('radio');
    const effort = own.getByRole('group', { name: '思考档位' });
    await expect(radios).toHaveCount(3);
    await expect(radios.first()).toHaveAttribute('aria-checked', 'true');
    await expect(radios.first().locator('.set-row-line')).toHaveText('假模型');

    // 档位落在实际用的型号上：「默认」时也能调，调完分工那行的字跟着变。
    await expect(effort).toBeVisible();
    await effort.getByRole('button', { name: 'low' }).click();
    await expect(effort.getByRole('button', { name: 'low' })).toHaveAttribute('aria-pressed', 'true');
    await expect(orderPage(page).locator('.brain-row[data-brain=claude] .brain-pick')).toHaveText('假模型 · low');
    await backToModels(page);
    await expect(duty(page, '大脑').locator('.brain-duty')).toHaveText('Claude · 假模型 · low');
    await openOrder(page);
    await radios.first().click();
    await radios.nth(1).click();
    await expect(radios.nth(1)).toHaveAttribute('aria-checked', 'true');
    await effort.getByRole('button', { name: 'high' }).click();
    await expect(effort.getByRole('button', { name: 'high' })).toHaveAttribute('aria-pressed', 'true');
    await expect(orderPage(page).locator('.brain-row[data-brain=claude] .brain-pick')).toHaveText('假模型 · high');
    await shotTo(join(homedir(), 'runs', 'yuan', '1203-models'), page, '06-大脑-专门挑');
    await radios.nth(2).click();
    await expect(effort).toHaveCount(0);
    await backToModels(page);
    await expect(duty(page, '大脑').locator('.brain-duty')).toHaveText('Claude · 简单');
    await expect(row(page, 'claude').locator('.prov-status')).toContainText('假模型');
    await expect(row(page, 'claude').locator('.prov-status')).not.toContainText('简单');
    expect(ownPick()).toEqual(before);

    // 点「默认」：跟回这家自己的默认。
    await openOrder(page);
    await radios.first().click();
    await expect(radios.first()).toHaveAttribute('aria-checked', 'true');
    await backToModels(page);
    await expect(duty(page, '大脑').locator('.brain-duty')).toHaveText('Claude · 假模型');

    // 再挑一次，也只是当大脑用的。
    await openOrder(page);
    await radios.getByText('简单', { exact: true }).click();
    await backToModels(page);
    await expect(duty(page, '大脑').locator('.brain-duty')).toHaveText('Claude · 简单');
    await expect(row(page, 'claude').locator('.prov-status')).toContainText('假模型');
    await expect(row(page, 'claude').locator('.prov-status')).not.toContainText('简单');
    await row(page, 'claude').locator('button.prov-main').click();
    await expect(page.locator('[data-brain-page=claude]').getByRole('radiogroup', { name: '模型' }).getByRole('radio').first()).toHaveAttribute('aria-checked', 'true');
    expect(ownPick()).toEqual(before);
    expect(yuan.ledger.db.prepare("SELECT value FROM settings WHERE key='brain.picks'").get()).toEqual({ value: JSON.stringify({ claude: { model: 'simple', effort: null } }) });
  });
});

test.describe('只用 Codex', () => {
  test.use({ brainScene: { claude: 'normal', codex: 'normal' } });

  test('断开 DeepSeek：从次序消失、出现在添加页；点连接排回最后；刷新后断开状态还在', async ({ page, yuan }) => {
    await yuan.open(page);
    await models(page);
    await row(page, 'deepseek').locator('button.prov-main').click();
    await dropHere(page.locator('[data-brain-page=deepseek]'));
    await expect(names(page)).toHaveText(['Claude', 'Codex']);
    await models(page);
    await openAdd(page);
    await expect(tile(page, 'deepseek')).toBeVisible();

    await page.reload();
    await models(page);
    await expect(names(page)).toHaveText(['Claude', 'Codex']);

    await openAdd(page);
    await connectFound(page, 'deepseek', 'DeepSeek');
    await backToModels(page);
    await expect(names(page)).toHaveText(['Claude', 'Codex', 'DeepSeek']);
    await openAdd(page);
    await expect(tile(page, 'deepseek')).toHaveCount(0);
  });
});

test.describe('Codex 没登录', () => {
  test.use({ brainScene: { claude: 'normal', codex: 'auth' } });

  test('Codex 那行写没登录；点它开官方授权页，登完那行亮起来能选', async ({ page, yuan }) => {
    await yuan.open(page);
    await models(page);
    await expect(row(page, 'codex').locator('.brain-warn')).toHaveText('未登录');
    await shotTo(SHOTS, page, '03-没登录');
    // 排到第一后，分工里大脑那行写它用不了的原因。
    await toFront(page, 'Codex');
    await expect(duty(page, '大脑').locator('.brain-duty')).toHaveText('Codex · 未登录');
    await expect(duty(page, '大脑').locator('.brain-duty')).toHaveAttribute('data-tone', 'warn');
    await row(page, 'codex').locator('button.prov-main').click();
    const popup = page.waitForEvent('popup');
    await page.locator('[data-brain-page=codex]').getByRole('button', { name: '登录', exact: true }).click();
    await expect.poll(async () => (await popup).url()).toBe('about:blank#fake-codex-login');
    await backToModels(page);
    await expect(row(page, 'codex').locator('.prov-status')).toContainText('假模型');
  });
});

test.describe('Claude 限流', () => {
  test.use({ brainScene: { claude: 'ratelimit', codex: 'normal' } });

  test('Codex 接上，回话带小标；模型页那行标限流、记一笔', async ({ page, yuan }) => {
    await yuan.open(page);
    await toFront(page, 'Codex');
    await toFront(page, 'Claude');
    await openOrder(page);
    await expect(orderNames(page)).toHaveText(['Claude', 'Codex', 'DeepSeek']);
    await closeSettings(page);
    await yuan.send(page, '在吗');
    await expect(lastReply(page)).toContainText('你好');
    await expect(page.locator('article.msg-yuan').last().locator('.msg-brain')).toHaveText('Codex');
    await shotTo(SHOTS, page, '04-降级小标');

    await openModels(page);
    await expect(row(page, 'claude').locator('.brain-warn')).toHaveText('限流');
    await expect(page.locator('#settings section[aria-label="最近换过"] dd').first()).toHaveText('Claude → Codex');
    await shotTo(SHOTS, page, '05-最近换过');
  });
});

test.describe('Claude 要跑命令', () => {
  test.use({ brainScene: { claude: 'permission', codex: 'approval' } });
  // 默认档对假 CLI 的 echo 直接放行；这里验审批卡本身，读写命令都改成先问。
  const askAll = (page: Page) => page.evaluate(async () => {
    for (const action of ['read_cmd', 'write_cmd']) {
      const r = await fetch('/api/settings/policy', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, effect: 'ask' }) });
      if (!r.ok) throw new Error(`policy ${r.status}`);
    }
  });

  test('Claude：输入框上方出卡，点「批」放行', async ({ page, yuan }) => {
    await yuan.open(page);
    await askAll(page);
    await toFront(page, 'Claude');
    await closeSettings(page);
    await yuan.send(page, '帮我跑个命令');
    const card = page.getByRole('alert', { name: 'Claude要跑命令' });
    await expect(card.locator('.permit-detail')).toContainText('echo aaa');
    await shotTo(SHOTS, page, '06-审批卡');
    await card.getByRole('button', { name: '批' }).click();
    await expect(card).toHaveCount(0);
    await expect(lastReply(page)).toHaveText('allow');
    expect(yuan.ledger.db.prepare('SELECT status FROM brain_permissions').all()).toEqual([{ status: 'approved' }]);
  });

  test('Codex：命令、改文件、联网逐张出卡，点「拒」都不放', async ({ page, yuan }) => {
    await yuan.open(page);
    await askAll(page);
    await toFront(page, 'Codex');
    await closeSettings(page);
    await yuan.send(page, '帮我跑个命令');
    for (let n = 0; n < 5; n++) {
      const card = page.locator('.permit').first();
      await expect(card).toBeVisible();
      const shown = await card.elementHandle();
      await card.getByRole('button', { name: '拒' }).click();
      await expect.poll(() => (yuan.ledger.db.prepare("SELECT count(*) AS n FROM brain_permissions WHERE status='denied'").get() as { n: number }).n).toBe(n + 1);
      // 拒过的卡要等推送到了才撤下，不等就会把下一次点在它身上。
      await shown?.waitForElementState('hidden');
    }
    await expect(page.locator('.permit')).toHaveCount(0);
    await expect(lastReply(page)).toContainText('你好');
    expect((yuan.ledger.db.prepare('SELECT status FROM brain_permissions').all() as { status: string }[]).map(r => r.status)).toEqual(Array(5).fill('denied'));
  });
});

// 卡带不带任务由 core 测过，这里看两张摞着时认不认得出、点任务名去不去得了，所以往 /api/brain 里塞两张。
test('两件活的工人同时要跑命令：各写明是哪个任务，名字长了也看得全，点名字去那个任务', async ({ page, yuan }) => {
  await yuan.open(page);
  const id = await yuan.dispatch(page, '删除配音草稿目录里的旧文件');
  const real = await page.evaluate(async () => (await fetch('/api/brain')).json() as Promise<object>);
  const permit = (key: string, task: { id: string; title: string }) => ({ id: key, short_code: key, brain: 'claude-code', channel: 'web', verb: '跑命令', detail: `rm -r ${key}`, created_at: new Date().toISOString(), task });
  await page.route('**/api/bootstrap?*', route => route.fulfill({ json: {} }));
  await page.route('**/api/brain', route => route.fulfill({ json: { ...real, permits: [permit('A1', { id: 'tkt-none', title: '清理封面' }), permit('B2', { id, title: '删除配音草稿目录里的旧文件' })] } }));
  await page.reload();
  await expect(page.getByRole('alert', { name: '「清理封面」：claude-code要跑命令' })).toBeVisible();
  const card = page.getByRole('alert', { name: '「删除配音草稿目录里的旧文件」：claude-code要跑命令' });
  await expect(card.locator('.permit-detail')).toHaveText('rm -r B2');
  const title = card.getByRole('button', { name: '删除配音草稿目录里的旧文件', exact: true });
  expect(await title.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await shotTo(SHOTS, page, '08-两件活同时等批');
  await title.click();
  await expect(page.locator('#workspace .thread-title')).toHaveText('删除配音草稿目录里的旧文件');
});

test('好几件活一起等批、窗口又矮：这一摞自己滚，最早那张不会顶到头像底下', async ({ page, yuan }) => {
  await yuan.open(page);
  const real = await page.evaluate(async () => (await fetch('/api/brain')).json() as Promise<object>);
  const permits = [1, 2, 3, 4].map(n => ({ id: `P${n}`, short_code: `P${n}`, brain: 'claude-code', channel: 'web', verb: '跑命令', detail: `rm -r /tmp/${'很长的目录名/'.repeat(20)}${n}`, created_at: new Date().toISOString(), task: { id: `tkt-${n}`, title: `第 ${n} 件` } }));
  await page.route('**/api/bootstrap?*', route => route.fulfill({ json: {} }));
  await page.route('**/api/brain', route => route.fulfill({ json: { ...real, permits } }));
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.reload();
  const [first, last] = [page.getByRole('button', { name: '第 1 件', exact: true }), page.getByRole('button', { name: '第 4 件', exact: true })];
  await expect(first).toBeVisible();
  const [name, head] = [await first.boundingBox(), await page.locator('.chat-head').boundingBox()];
  if (!name || !head) throw new Error('卡或头像没画出来');
  expect(name.y).toBeGreaterThan(head.y + head.height);
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await shotTo(SHOTS, page, '09-四件活同时等批');
});

// 电脑操控的批准卡：卡本身由 core 测过，这里只看图和圈画对没有，所以往 /api/brain 里塞一张。
test('批准卡带截图：图显示出来，圈在要点的位置；点「始终允许」发的是 always', async ({ page, yuan }) => {
  await yuan.open(page);
  const picture = await page.screenshot();
  const real = await page.evaluate(async () => (await fetch('/api/brain')).json() as Promise<object>);
  const permit = { id: 'e2e-shot', short_code: 'AB12', brain: '元', channel: 'web', verb: '操作电脑', detail: '在微信里点「右下角图标」', always: '始终允许微信', created_at: new Date().toISOString(), shot: { x: 25, y: 75 } };
  // 首屏那份合并接口里也有 brain，让它空着，看板才单独去要。
  await page.route('**/api/bootstrap?*', route => route.fulfill({ json: {} }));
  await page.route('**/api/brain', route => route.fulfill({ json: { ...real, permits: [permit] } }));
  await page.route('**/api/brain/permits/e2e-shot/shot', route => route.fulfill({ contentType: 'image/png', body: picture }));
  await page.reload();
  const card = page.getByRole('alert', { name: '元要操作电脑' });
  await expect(card.locator('.permit-detail')).toHaveText('在微信里点「右下角图标」');
  const image = card.getByRole('img', { name: '要操作的窗口' });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await shotTo(SHOTS, page, '07-带截图的审批卡');
  const box = await image.boundingBox();
  const ring = await card.locator('.permit-shot i').boundingBox();
  if (!box || !ring) throw new Error('图或圈没画出来');
  expect(Math.abs(ring.x + ring.width / 2 - (box.x + box.width * 0.25))).toBeLessThan(2);
  expect(Math.abs(ring.y + ring.height / 2 - (box.y + box.height * 0.75))).toBeLessThan(2);
  // 窄屏上右栏盖住整页，先收起来。
  await page.getByRole('button', { name: '收起右栏' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await shotTo(SHOTS, page, '08-带截图的审批卡-窄');
  // 窄屏上三个钮都在卡里，说这一步的那行没被挤没。
  const [whole, detail, last] = [await card.boundingBox(), await card.locator('.permit-detail').boundingBox(), await card.getByRole('button', { name: '批' }).boundingBox()];
  if (!whole || !detail || !last) throw new Error('卡没画全');
  expect(last.x + last.width).toBeLessThanOrEqual(whole.x + whole.width);
  expect(detail.width).toBeGreaterThan(150);
  const sent = page.waitForRequest('**/api/brain/permits/e2e-shot/always');
  await card.getByRole('button', { name: '始终允许微信' }).click();
  expect((await sent).method()).toBe('POST');
});
