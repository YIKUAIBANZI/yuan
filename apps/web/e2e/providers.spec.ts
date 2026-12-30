// 设置 → 模型 → 提供方：卡片、停用、显示名、型号、添加页（本机扫到的、预置、登记处、本机命令）。
// 两家 CLI 和登记处都是假的；npx 是个假脚本，直接起假的 ACP 对端。
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import { addPage, back, backToModels, brainNames, dropHere, duty, openAdd, openModels, openOrder, orderNames, orderPage, toFront } from './shared.ts';

const providers = (page: Page) => page.locator('#settings section[aria-label="提供方"]');
const row = (page: Page, id: string) => providers(page).locator(`.brain-row[data-brain=${id}]`);
const own = (page: Page, id: string) => page.locator(`#settings [data-brain-page=${id}]`);
const anyOwn = (page: Page) => page.locator('#settings [data-brain-page]');
const reg = (page: Page, id: string) => addPage(page).locator(`[data-registry=${id}]`);
const modelList = (page: Page, id: string) => own(page, id).getByRole('radiogroup', { name: '模型' });
const modelNames = (page: Page, id: string) => modelList(page, id).locator('.prov-model-name');
/** 大脑页里排第一那家的「模型」一组。 */
const headModels = (page: Page) => orderPage(page).getByRole('radiogroup', { name: '模型', exact: true });
const brainDuty = (page: Page) => duty(page, '大脑').locator('.brain-duty');
/** 进了某一家的页以后，「运行信息」里的一项；平时收着，先点开。 */
async function fact(page: Page, name: '版本' | '可执行文件') {
  const fold = anyOwn(page).getByRole('button', { name: '运行信息', exact: true });
  if (await fold.getAttribute('aria-expanded') !== 'true') await fold.click();
  return anyOwn(page).locator('.set-facts > div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${name}$`) }) }).locator('dd');
}
const fakeAcp = `${process.execPath} ${fileURLToPath(new URL('../../core/test/fakes/fake-acp-brain.mjs', import.meta.url))} --mode=bare`;
const headModelRadios = async (page: Page) => {
  await openOrder(page);
  return headModels(page).getByRole('radio');
};
/** 登记处按平台给安装包；CI 的看板测试跑在 ubuntu。 */
const everywhere = <T>(target: T) => Object.fromEntries(['darwin-aarch64', 'darwin-x86_64', 'linux-aarch64', 'linux-x86_64'].map(p => [p, target]));
const bin = everywhere({ cmd: './fake-bin-agent' });
const entries = (version: string) => [
  { id: 'fake-npx', name: 'Fake Npx', version, description: '命令来自 npx 的测试 agent', distribution: { npx: { package: '@fake/npx-agent' } } },
  { id: 'fake-bin', name: 'Fake Binary', version: '0.3.0', description: '只有二进制的测试 agent', distribution: { binary: bin } },
  { id: 'hermes', name: 'Hermes Agent', version: '0.9.0', description: '本机已经装了的那家', distribution: { npx: { package: 'hermes-agent' } } },
  { id: 'fake-site', name: 'Fake Site', version: '2.0.0', description: '带网站的测试 agent', website: 'https://example.test/fake-site', distribution: { npx: { package: '@fake/site' } } },
];

test.describe('两家都登着', () => {
  test.use({ brainScene: { claude: 'three-models', codex: 'normal' } });

  test('卡片：每行名字、版本、状态；表头写多久前检查，重新检查后还在', async ({ page, yuan }) => {
    await yuan.open(page);
    await openModels(page);
    await expect(brainNames(page)).toHaveText(['DeepSeek', 'Claude', 'Codex']);
    await expect(row(page, 'claude').locator('.prov-version')).toHaveText('2.1.140');
    await expect(row(page, 'codex').locator('.prov-version')).toHaveText('0.134.0');
    await expect(row(page, 'claude').locator('.prov-status')).toContainText('已登录');
    await expect(row(page, 'deepseek').locator('.prov-status')).toContainText('API');
    const checked = providers(page).locator('.prov-checked');
    await expect(checked).toHaveText(/^(刚刚|\d+ 分钟前)检查$/);
    const recheck = providers(page).getByRole('button', { name: '重新检查', exact: true });
    await recheck.click();
    await expect(recheck).toBeEnabled();
    await expect(checked).toHaveText(/^(刚刚|\d+ 分钟前)检查$/);
  });

  test('停用：行上写停用，刷新还在；大脑页也没有它；打开就回来；排第一的停用后下一家接话', async ({ page, yuan }) => {
    await yuan.open(page);
    await toFront(page, 'Claude');
    await expect(brainDuty(page)).toContainText('Claude');
    const toggle = row(page, 'claude').getByRole('switch', { name: '启用 Claude' });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(row(page, 'claude').locator('.prov-status')).toHaveText('停用');
    await expect(row(page, 'claude')).toHaveAttribute('data-off', '');
    await page.reload();
    await openModels(page);
    await expect(row(page, 'claude').locator('.prov-status')).toHaveText('停用');
    await openOrder(page);
    await expect(orderNames(page)).not.toContainText(['Claude']);
    await backToModels(page);
    // 排第一的停用了，DeepSeek 顶上。
    await expect(brainDuty(page)).toContainText('DeepSeek');

    await row(page, 'claude').getByRole('switch', { name: '启用 Claude' }).click();
    await expect(row(page, 'claude').locator('.prov-status')).toContainText('已登录');
    await expect(row(page, 'claude')).not.toHaveAttribute('data-off', '');
    await openOrder(page);
    await expect(orderNames(page)).toContainText(['Claude']);
  });

  test('显示名：在它自己的页改，列表跟着变；清空回原名；刷新还在', async ({ page, yuan }) => {
    await yuan.open(page);
    await openModels(page);
    await row(page, 'codex').locator('button.prov-main').click();
    const input = own(page, 'codex').getByLabel('显示名');
    await input.fill('我的 Codex');
    await input.press('Enter');
    await expect(own(page, 'codex').getByRole('heading', { name: /我的 Codex/ })).toBeVisible();
    await backToModels(page);
    await expect(brainNames(page)).toHaveText(['DeepSeek', 'Claude', '我的 Codex']);
    await page.reload();
    await openModels(page);
    await expect(brainNames(page)).toHaveText(['DeepSeek', 'Claude', '我的 Codex']);

    await row(page, 'codex').locator('button.prov-main').click();
    await own(page, 'codex').getByLabel('显示名').fill('');
    await own(page, 'codex').getByLabel('显示名').press('Enter');
    await backToModels(page);
    await expect(brainNames(page)).toHaveText(['DeepSeek', 'Claude', 'Codex']);
  });

  test('型号：常用排前面；停用的不在大脑页的模型里也点不成默认；默认被停用换一个；Alt+↓ 往后挪，刷新还在', async ({ page, yuan }) => {
    await yuan.open(page);
    await toFront(page, 'Claude');
    await row(page, 'claude').locator('button.prov-main').click();
    await expect(modelNames(page, 'claude')).toHaveText(['Opus', 'Sonnet', 'Haiku']);
    const radio = (name: string) => modelList(page, 'claude').getByRole('radio', { name, exact: true });
    await expect(radio('Opus')).toHaveAttribute('aria-checked', 'true');

    // 常用：大脑页的模型里排到「默认」后面第一个。
    await own(page, 'claude').getByRole('button', { name: '常用 Haiku', exact: true }).click();
    await expect(own(page, 'claude').getByRole('button', { name: '常用 Haiku', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await backToModels(page);
    await expect(await headModelRadios(page)).toHaveText([/^默认/, 'Haiku', 'Opus', 'Sonnet']);
    await backToModels(page);

    // 停用 Sonnet：大脑页里没有，那一行也点不了。
    await openModels(page);
    await row(page, 'claude').locator('button.prov-main').click();
    await modelList(page, 'claude').locator('[data-model=sonnet]').getByRole('switch', { name: '启用 Sonnet' }).click();
    await expect(radio('Sonnet')).toBeDisabled();
    await backToModels(page);
    await expect(await headModelRadios(page)).toHaveText([/^默认/, 'Haiku', 'Opus']);
    await backToModels(page);

    // 默认的 Opus 被停用，默认换到别的型号。
    await row(page, 'claude').locator('button.prov-main').click();
    await modelList(page, 'claude').locator('[data-model=opus]').getByRole('switch', { name: '启用 Opus' }).click();
    await expect(radio('Opus')).toBeDisabled();
    await expect(radio('Opus')).toHaveAttribute('aria-checked', 'false');
    await expect(modelList(page, 'claude').getByRole('radio', { checked: true })).toHaveCount(1);
    await modelList(page, 'claude').locator('[data-model=opus]').getByRole('switch', { name: '启用 Opus' }).click();
    await modelList(page, 'claude').locator('[data-model=sonnet]').getByRole('switch', { name: '启用 Sonnet' }).click();

    // 键盘挪先后：Opus 往后一格，刷新还在。
    await radio('Opus').focus();
    await page.keyboard.press('Alt+ArrowDown');
    await expect(modelNames(page, 'claude')).toHaveText(['Sonnet', 'Opus', 'Haiku']);
    await page.reload();
    await openModels(page);
    await row(page, 'claude').locator('button.prov-main').click();
    await expect(modelNames(page, 'claude')).toHaveText(['Sonnet', 'Opus', 'Haiku']);
  });
});

test.describe('添加页', () => {
  test('预置点一下进表单，服务商已选好；自定义 API 是空表单', async ({ page, yuan }) => {
    await yuan.open(page);
    await openModels(page);
    await openAdd(page);
    await addPage(page).getByRole('button', { name: '添加 MiniMax', exact: true }).click();
    const form = page.locator('#settings form').filter({ has: page.getByLabel('服务商') });
    await expect(form.getByLabel('服务商')).not.toHaveValue('');
    await expect(form.getByLabel('请求地址')).not.toHaveValue('');
    await back(page, '添加提供方').click();

    await addPage(page).getByRole('button', { name: '添加 自定义 API', exact: true }).click();
    await expect(form.getByLabel('服务商')).toHaveValue('');
    await expect(form.getByLabel('请求地址')).toHaveValue('');
    await expect(form.getByLabel('模型 ID')).toHaveValue('');
  });

  test.describe('登记处', () => {
    test.beforeEach(async ({ yuan }) => { yuan.registry.agents = entries('1.0.0'); });

    test('列出来；搜名字和说明；搜不到写没有；没装的没有添加钮；网站在新标签页开', async ({ page, yuan }) => {
      await yuan.open(page);
      await openModels(page);
      await openAdd(page);
      await expect(reg(page, 'fake-npx')).toBeVisible();
      await expect(reg(page, 'fake-npx').locator('.prov-version')).toHaveText('1.0.0');
      await expect(reg(page, 'fake-bin')).toHaveAttribute('data-state', 'missing');
      await expect(reg(page, 'fake-bin')).toContainText('未安装');
      await expect(reg(page, 'fake-bin').getByRole('button', { name: /^添加/ })).toHaveCount(0);
      await expect(reg(page, 'hermes')).not.toHaveAttribute('data-state', 'missing');

      const search = addPage(page).getByLabel('搜索 Agent');
      await search.fill('fake npx');
      await expect(addPage(page).locator('[data-registry]')).toHaveCount(1);
      await search.fill('二进制');
      await expect(addPage(page).locator('[data-registry]')).toHaveText(/Fake Binary/);
      await expect(addPage(page).locator('[data-registry]')).toHaveCount(1);
      await search.fill('zzzz不存在');
      await expect(addPage(page).locator('.set-none')).toHaveText('没有找到');
      await search.fill('');

      await page.context().route('https://example.test/**', r => r.fulfill({ body: 'ok', contentType: 'text/html' }));
      const link = reg(page, 'fake-site').getByRole('link', { name: 'Fake Site 的网站' });
      await expect(link).toHaveAttribute('target', '_blank');
      const opened = page.context().waitForEvent('page');
      await link.click();
      expect((await opened).url()).toBe('https://example.test/fake-site');
    });

    test('添加：落到它的页，有版本和移除；回添加页写已添加；移除后卡片里没了', async ({ page, yuan }) => {
      await yuan.open(page);
      await openModels(page);
      await openAdd(page);
      await reg(page, 'fake-npx').getByRole('button', { name: '添加 Fake Npx', exact: true }).click();
      await expect(anyOwn(page)).toBeVisible();
      await expect(anyOwn(page).locator('.set-hero-name')).toContainText('Fake Npx');
      await expect(await fact(page, '版本')).toHaveText('1.0.0');
      await expect(anyOwn(page).getByRole('button', { name: '移除', exact: true })).toBeVisible();
      await backToModels(page);
      await expect(brainNames(page)).toContainText(['Fake Npx']);
      await openAdd(page);
      await expect(reg(page, 'fake-npx')).toHaveAttribute('data-state', 'added');
      await expect(reg(page, 'fake-npx')).toContainText('已添加');
      await backToModels(page);

      await providers(page).locator('.brain-row', { hasText: 'Fake Npx' }).locator('button.prov-main').click();
      await dropHere(anyOwn(page), '移除');
      await expect(brainNames(page).first()).toBeVisible();
      await expect(brainNames(page)).not.toContainText(['Fake Npx']);
    });

    test('登记处出了新版：页上写新版本号，点了版本变、按钮没了', async ({ page, yuan }) => {
      await yuan.open(page);
      await openModels(page);
      await openAdd(page);
      await reg(page, 'fake-npx').getByRole('button', { name: '添加 Fake Npx', exact: true }).click();
      await expect(await fact(page, '版本')).toHaveText('1.0.0');
      await expect(anyOwn(page).locator('.prov-update')).toHaveCount(0);
      await backToModels(page);

      yuan.registry.agents = entries('1.1.0');
      yuan.registry.expire();
      // 进这家的页会自己去问一次登记处。
      await providers(page).locator('.brain-row', { hasText: 'Fake Npx' }).locator('button.prov-main').click();
      const update = anyOwn(page).locator('.prov-update');
      await expect(anyOwn(page).locator('.set-fixbar')).toContainText('新版本 1.1.0');
      await update.click();
      await expect(update).toHaveCount(0);
      await expect(await fact(page, '版本')).toHaveText('1.1.0');
    });
    test('只给安装包的：带校验值的行上写下载，点添加现装到数据目录；没校验值的写没装、没有添加钮', async ({ page, yuan }) => {
      const archive = 'https://example.test/pack-agent.bin';
      const bytes = Buffer.from(`#!/bin/sh\nexec ${fakeAcp}\n`);
      yuan.downloads.set(archive, bytes);
      const target = { archive, cmd: './pack-agent', sha256: createHash('sha256').update(bytes).digest('hex') };
      yuan.registry.agents = [
        { id: 'pack-ok', name: 'Pack Ok', version: '1.2.0', description: '只给安装包、带校验值', distribution: { binary: everywhere(target) } },
        { id: 'pack-bare', name: 'Pack Bare', version: '1.0.0', description: '只给安装包、没校验值', distribution: { binary: everywhere({ ...target, sha256: undefined }) } },
      ];
      await yuan.open(page);
      await openModels(page);
      await openAdd(page);
      await expect(reg(page, 'pack-ok')).toContainText('下载');
      await expect(reg(page, 'pack-bare')).toContainText('未安装');
      await expect(reg(page, 'pack-bare').getByRole('button', { name: /^添加/ })).toHaveCount(0);
      await reg(page, 'pack-ok').getByRole('button', { name: '添加 Pack Ok', exact: true }).click();
      await expect(anyOwn(page).locator('.set-hero-name')).toContainText('Pack Ok');
      await expect(await fact(page, '版本')).toHaveText('1.2.0');
      await expect(await fact(page, '可执行文件')).toContainText('agents/pack-ok/1.2.0/');
    });

    test('登记处 Antigravity 登录后可在系统回复和整理记忆里选用', async ({ page, yuan }) => {
      const archive = 'https://example.test/agy-agent.bin';
      const authFile = join(mkdtempSync(join(tmpdir(), 'pw-agy-')), 'authed');
      const fakeBin = fileURLToPath(new URL('../../core/test/fakes/fake-acp-brain.mjs', import.meta.url));
      const bytes = Buffer.from(`#!/bin/sh\nexec "${process.execPath}" "${fakeBin}" --mode=auth-methods --auth-file="${authFile}" "$@"\n`);
      yuan.downloads.set(archive, bytes);
      const target = { archive, cmd: './agy_acp_server.par', sha256: createHash('sha256').update(bytes).digest('hex') };
      yuan.registry.agents = [
        { id: 'antigravity-acp', name: 'Google Antigravity', version: '1.5.2', description: 'Google AI coding agent',
          distribution: { binary: everywhere(target) } },
      ];
      await yuan.open(page);
      await openModels(page);
      await openAdd(page);
      await reg(page, 'antigravity-acp').getByRole('button', { name: '添加 Google Antigravity', exact: true }).click();
      const detail = own(page, 'antigravity-acp');
      await expect(detail).toBeVisible();
      await expect(detail.locator('.set-fixbar > span').first()).toHaveText('未登录');
      // 不再把裸的 agy_acp_server.par 当登录命令吐出来；terminal 方式带完整绝对路径和 --login。
      const methods = detail.getByRole('list', { name: '登录方式' });
      await expect(methods).toBeVisible();
      await expect(methods.locator('[data-auth-method=tui] .cmd code')).toContainText('agents/antigravity-acp/1.5.2/agy_acp_server.par --login');

      // 缺环境变量的方式点登录当场显示报错。
      await methods.locator('[data-auth-method=api-key]').getByRole('button', { name: '登录', exact: true }).click();
      await expect(detail.getByRole('alert')).toContainText('GEMINI_API_KEY not set');

      // 点 Google 登录（ACP authenticate）成功后自动变成已登录并列出模型。
      await methods.locator('[data-auth-method=oauth-personal]').getByRole('button', { name: '登录', exact: true }).click();
      await expect(detail.locator('.set-hero-line')).toContainText('已登录');
      await expect(modelNames(page, 'antigravity-acp')).toHaveText(['Sonnet', 'Opus']);

      await openModels(page);
      await duty(page, '系统回复').getByRole('button').click();
      const notice = page.getByRole('region', { name: '系统回复', exact: true });
      const provider = notice.getByRole('radiogroup', { name: '提供方' }).getByRole('radio', { name: 'Google Antigravity' });
      await provider.click();
      const pick = notice.getByRole('radiogroup', { name: '模型' }).getByRole('radio', { name: 'Opus' });
      const savedPick = page.waitForResponse(r => r.url().endsWith('/api/brain/notice') && r.request().method() === 'PUT');
      await pick.click();
      expect((await savedPick).ok()).toBe(true);
      await page.reload();
      await openModels(page);
      await expect(duty(page, '系统回复')).toContainText('Google Antigravity · Opus');
      await duty(page, '整理记忆').getByRole('button').click();
      const consolidate = page.getByRole('region', { name: '整理记忆', exact: true });
      await expect(consolidate.getByRole('radio', { name: 'Google Antigravity' })).toBeVisible();
    });
  });

  test('本机 ACP 命令：填名字和命令就加；改命令保存；找不到的命令说原因；能移除', async ({ page, yuan }) => {
    await yuan.open(page);
    await openModels(page);
    await openAdd(page);
    await addPage(page).getByRole('button', { name: '本机 ACP 命令', exact: true }).click();
    const form = addPage(page).getByRole('form', { name: '本机 ACP 命令' });
    await form.getByLabel('名字').fill('我的 Agent');
    await form.getByLabel('命令').fill('no-such-agent-binary');
    await form.getByRole('button', { name: '添加', exact: true }).click();
    await expect(form.getByRole('alert')).toBeVisible();

    await form.getByLabel('命令').fill(fakeAcp);
    await form.getByRole('button', { name: '添加', exact: true }).click();
    await expect(anyOwn(page).locator('.set-hero-name')).toContainText('我的 Agent');
    const command = anyOwn(page).getByLabel('命令');
    await expect(command).toHaveValue(fakeAcp);
    await expect(anyOwn(page).getByRole('button', { name: '保存', exact: true })).toHaveCount(0);

    await command.fill(`${fakeAcp} --mode=bare`);
    await anyOwn(page).getByRole('button', { name: '保存', exact: true }).click();
    await expect(anyOwn(page).getByRole('button', { name: '保存', exact: true })).toHaveCount(0);
    await command.fill('no-such-agent-binary');
    await anyOwn(page).getByRole('button', { name: '保存', exact: true }).click();
    await expect(anyOwn(page).getByRole('alert')).toBeVisible();

    await dropHere(anyOwn(page), '移除');
    await expect(brainNames(page).first()).toBeVisible();
    await expect(brainNames(page)).not.toContainText(['我的 Agent']);
  });
});

test.describe('Codex 没登录时重新检测', () => {
  test.use({ brainScene: { claude: 'normal', codex: 'auth' } });

  test('点「登录」后再点「重新检测」，条上换成新给的原因，不再写「请在浏览器中完成登录」', async ({ page, yuan }) => {
    // 登录停在「去浏览器里点」上；重新检测之后 core 给一句新原因。
    let checked = false;
    await page.route('**/api/brain/codex/login', route => route.fulfill({ json: { pending: true } }));
    await page.route(/\/api\/brain(\/detect)?$/, async route => {
      if (route.request().url().endsWith('/detect')) checked = true;
      const response = await route.fetch();
      const body = await response.json() as { brains: { id: string; unavailable?: { reason: string } }[] };
      const codex = body.brains.find(b => b.id === 'codex');
      if (checked && codex?.unavailable) codex.unavailable.reason = '登录已过期';
      await route.fulfill({ response, json: body });
    });
    await yuan.open(page);
    await openModels(page);
    await row(page, 'codex').locator('button.prov-main').click();
    const bar = own(page, 'codex').locator('.set-fixbar');
    await own(page, 'codex').getByRole('button', { name: '登录', exact: true }).click();
    await expect(bar).toContainText('请在浏览器中完成登录');
    await own(page, 'codex').getByRole('button', { name: '重新检测', exact: true }).click();
    await expect(bar).toContainText('登录已过期');
    await expect(bar).not.toContainText('请在浏览器中完成登录');
  });
});
