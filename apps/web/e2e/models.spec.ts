// 资料 → 模型：主人自己加、改、删模型，和「连接」分组。假端点是 fixture 里的 yuan.llm，密钥放内存替身。
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { startFakeJev } from './fake-jev.ts';
import { addPage, backToModels, brainNames, closeSettings, duty, openAdd, openModels, openOrder, shotTo, toFront, visibleText } from './shared.ts';

const SHOTS = join(homedir(), 'yuan-v1', 'models');
// 模型页按 Orca 的 agents 页改版后的走查图。
const RUNS = join(homedir(), 'runs', 'yuan', '1203-models');
const KEY = 'sk-test-SECRET-9f8e7d6c';
const names = (page: Page) => brainNames(page);
const providers = (page: Page) => page.locator('#settings section[aria-label="提供方"]');
const lastReply = (page: Page) => page.locator('article.msg-yuan div.msg-text[data-message-text]').last();
const form = (page: Page) => page.locator('form.form');
const submit = (page: Page, name: string) => form(page).getByRole('button', { name, exact: true });

const modelsPage = openModels;
async function fill(page: Page, yuan: Yuan, over: { model?: string; label?: string; key?: string; url?: string } = {}) {
  await form(page).getByLabel('请求地址').fill(over.url ?? `${yuan.llm.baseUrl}/v1`);
  await form(page).getByLabel('模型 ID').fill(over.model ?? 'my-model');
  if (over.label) await form(page).getByLabel('展示名称').fill(over.label);
  await form(page).getByLabel('API 密钥').fill(over.key ?? KEY);
}
async function openNew(page: Page) {
  await openAdd(page);
  await addPage(page).getByRole('button', { name: '展开', exact: true }).click();
  await addPage(page).locator('[data-tile=custom]').click();
  await addPage(page).getByRole('button', { name: '下一步', exact: true }).click();
  await expect(form(page)).toBeVisible();
}
/** 走一遍界面加一个模型，回到模型页。 */
async function add(page: Page, yuan: Yuan, over: Parameters<typeof fill>[2] = {}) {
  await openNew(page);
  await fill(page, yuan, over);
  await submit(page, '添加模型').click();
  await expect(form(page)).toHaveCount(0);
}

test('加一个模型：试通才存，密钥只进钥匙串，排到最前由它答话', async ({ page, yuan }) => {
  await yuan.open(page);
  await modelsPage(page);
  const before = await names(page).count();
  await openNew(page);
  await fill(page, yuan);
  await shotTo(SHOTS, page, '01-填好的表单');
  const probed = yuan.llm.requests.length;
  await submit(page, '添加模型').click();
  await expect(form(page)).toHaveCount(0);
  await expect(names(page)).toHaveCount(before + 1);
  await expect(names(page).last()).toHaveText('my-model');
  await shotTo(SHOTS, page, '02-加完后的模型页');

  const probes = yuan.llm.requests.slice(probed).filter(r => r.url.endsWith('/v1/chat/completions'));
  expect(probes).toHaveLength(1);
  expect(probes[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  expect([...yuan.modelKeys.values()]).toEqual([KEY]);
  expect(await visibleText(page)).not.toContain(KEY);
  const api = await page.evaluate(async () => {
    const r = await fetch('/api/brain');
    return { ok: r.ok, text: await r.text() };
  });
  expect(api.ok).toBe(true);
  expect(api.text).not.toContain(KEY);

  await toFront(page, 'my-model');
  await closeSettings(page);
  yuan.llm.plan.push({ text: '新模型在答' });
  await yuan.send(page, '在吗');
  await expect(lastReply(page)).toHaveText('新模型在答');
});

test('连不上不存：密钥不对、地址不通都留在表单上说原因', async ({ page, yuan }) => {
  await yuan.open(page);
  await modelsPage(page);
  const before = await names(page).count();
  await openNew(page);
  await fill(page, yuan);
  yuan.llm.plan.push({ status: 401 });
  await submit(page, '添加模型').click();
  await expect(page.getByRole('alert').filter({ hasText: '密钥不对' })).toBeVisible();
  await expect(form(page)).toBeVisible();
  expect(yuan.modelKeys.size).toBe(0);

  await form(page).getByLabel('请求地址').fill('http://127.0.0.1:9/v1');
  await expect(page.locator('p.form-error')).toHaveCount(0);
  await submit(page, '添加模型').click();
  await expect(page.getByRole('alert').filter({ hasText: '连不上这个地址' })).toBeVisible();
  expect(yuan.modelKeys.size).toBe(0);

  await modelsPage(page);
  await expect(names(page)).toHaveCount(before);
});

test('表单的小动作：必填、地址后缀、接口格式、密钥显隐、重置', async ({ page, yuan }) => {
  await yuan.open(page);
  await modelsPage(page);
  await openNew(page);
  const url = form(page).getByLabel('请求地址');
  const suffix = form(page).locator('.field-suffix[aria-label="补在后面"]');
  const key = form(page).getByLabel('API 密钥');

  // 没填全也能点：不发请求，停在缺的那一格上。
  const before = yuan.llm.requests.length;
  await submit(page, '添加模型').click();
  await expect(url).toBeFocused();
  await expect(suffix).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重置', exact: true })).toHaveCount(0);
  await url.fill('https://example.test/v1');
  await form(page).getByLabel('模型 ID').fill('m');
  await submit(page, '添加模型').click();
  await expect(key).toBeFocused();
  expect(yuan.llm.requests.length).toBe(before);
  await key.fill('k');

  await expect(suffix).toHaveText('/chat/completions');
  await form(page).getByRole('switch', { name: '完整 URL' }).click();
  await expect(suffix).toHaveCount(0);
  await form(page).getByRole('switch', { name: '完整 URL' }).click();
  await form(page).getByLabel('接口格式').selectOption({ label: 'Anthropic Messages' });
  await expect(suffix).toHaveText('/v1/messages');

  await expect(key).toHaveAttribute('type', 'password');
  await form(page).getByRole('button', { name: '显示密钥' }).click();
  await expect(key).toHaveAttribute('type', 'text');
  await form(page).getByRole('button', { name: '隐藏密钥' }).click();
  await expect(key).toHaveAttribute('type', 'password');

  await page.getByRole('button', { name: '重置', exact: true }).click();
  await expect(url).toHaveValue('');
  await expect(form(page).getByLabel('模型 ID')).toHaveValue('');
  await expect(key).toHaveValue('');
  await expect(form(page).getByLabel('接口格式')).toHaveValue('openai-completions');
  await expect(page.getByRole('button', { name: '重置', exact: true })).toHaveCount(0);
});

test('改和删：改名不换密钥；删掉后一并清掉密钥', async ({ page, yuan }) => {
  await yuan.open(page);
  await modelsPage(page);
  const before = await names(page).count();
  await add(page, yuan);
  await providers(page).locator('button.prov-main', { hasText: 'my-model' }).click();
  await expect(form(page).getByLabel('API 密钥')).toHaveAttribute('placeholder', '已存');
  await form(page).getByLabel('展示名称').fill('我的模型');
  await submit(page, '保存').click();
  await expect(form(page)).toHaveCount(0);
  await expect(names(page).last()).toHaveText('我的模型');
  await expect(names(page)).toHaveCount(before + 1);
  expect([...yuan.modelKeys.values()]).toEqual([KEY]);

  await providers(page).locator('button.prov-main', { hasText: '我的模型' }).click();
  await form(page).getByRole('button', { name: '删除', exact: true }).click();
  await shotTo(SHOTS, page, '03-删除确认');
  await form(page).getByRole('group', { name: '确认删除' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(form(page)).toHaveCount(0);
  await expect(names(page)).toHaveCount(before);
  await expect(names(page).filter({ hasText: '我的模型' })).toHaveCount(0);
  expect(yuan.modelKeys.size).toBe(0);
});

test.describe('连接方式', () => {
  test.use({ brainScene: { claude: 'normal', codex: 'auth' } });

  test('Claude 写原生；Codex 要登录；重新检查后提供方和添加页里扫到的还在', async ({ page, yuan }) => {
    await yuan.open(page);
    await modelsPage(page);
    const claude = page.locator('#settings .brain-row[data-brain=claude]');
    await expect(claude.locator('.brain-via')).toHaveText('原生');
    await expect(page.locator('#settings .brain-row[data-brain=codex] .brain-warn')).toHaveText('未登录');
    await shotTo(SHOTS, page, '04-连接');
    const recheck = page.getByRole('button', { name: '重新检查', exact: true });
    await recheck.click();
    await expect(recheck).toBeEnabled();
    await expect(names(page)).toHaveText(['DeepSeek', 'Claude', 'Codex']);
    await openAdd(page);
    await expect(addPage(page).locator('[data-found]')).toHaveCount(2);
  });
});

test('预置：选服务商就填好接口格式和地址，型号从它的清单里挑；填好的还能改', async ({ page, yuan }) => {
  await yuan.open(page);
  await modelsPage(page);
  await openNew(page);
  const preset = form(page).getByLabel('服务商');
  const url = form(page).getByLabel('请求地址');
  const model = form(page).getByLabel('模型 ID');
  // 没选预置时没有挑型号的钮。
  await expect(preset).toHaveValue('');
  await expect(form(page).getByRole('button', { name: '挑一个型号' })).toHaveCount(0);

  await preset.selectOption({ label: 'MiniMax' });
  await expect(form(page).getByLabel('接口格式')).toHaveValue('anthropic-messages');
  await expect(url).toHaveValue('https://api.minimaxi.com/anthropic');
  await expect(form(page).locator('.field-suffix[aria-label="补在后面"]')).toHaveText('/v1/messages');

  await preset.selectOption({ label: 'DeepSeek' });
  await expect(form(page).getByLabel('接口格式')).toHaveValue('openai-completions');
  await expect(url).toHaveValue('https://api.deepseek.com');
  await form(page).getByRole('button', { name: '挑一个型号' }).click();
  const menu = page.getByRole('menu', { name: '挑一个型号' });
  await expect(menu.getByRole('menuitemradio').first()).toBeVisible();
  const first = menu.getByRole('menuitemradio').first();
  await first.click();
  await expect(model).not.toHaveValue('');
  await shotTo(SHOTS, page, '10-选了预置');

  // 预置只是填好，照样能手改；重置回到没选预置。
  await url.fill(`${yuan.llm.baseUrl}/v1`);
  await model.fill('my-own');
  await expect(preset).toHaveValue('deepseek');
  await page.getByRole('button', { name: '重置', exact: true }).click();
  await expect(preset).toHaveValue('');
  await expect(url).toHaveValue('');
});

test.describe('Claude 原生没装', () => {
  test.use({ brainScene: { claude: 'acp', codex: 'normal' } });

  test('连接写 ACP；排到第一后照样回话，不带小标', async ({ page, yuan }) => {
    await yuan.open(page);
    await modelsPage(page);
    await expect(page.locator('#settings .brain-row[data-brain=claude]')).toHaveAttribute('data-transport', 'acp');
    await expect(page.locator('#settings .brain-row[data-brain=claude] .brain-via')).toHaveText('ACP');
    await expect(page.locator('#settings .brain-row[data-brain=codex] .brain-via')).toHaveText('原生');
    await shotTo(SHOTS, page, '05-走ACP');
    await toFront(page, 'Claude');
    await closeSettings(page);
    await yuan.send(page, '在吗');
    await expect(lastReply(page)).toContainText('你好，Banz。');
    await expect(page.locator('.msg-brain')).toHaveCount(0);
  });
});

const dutyText = (page: Page, name: Parameters<typeof duty>[1]) => duty(page, name).locator('.brain-duty');
const background = (page: Page) => page.evaluate(async () => {
  const r = await fetch('/api/brain');
  const text = await r.text();
  return { text, background: (JSON.parse(text) as { background: { intent_url: string; consolidate: { value: string | null; options: { id: string; label: string }[] } } }).background };
});

test('意图：接 Jev 要先试通；改模型不用重填密钥；断开后回到没接', async ({ page, yuan }) => {
  const jev = await startFakeJev();
  const JEV_KEY = 'jev-test-SECRET-1a2b3c';
  const intent = page.locator('#settings [data-model-page=intent]');
  const field = (label: string) => intent.getByLabel(label, { exact: true });
  const save = intent.getByRole('button', { name: '保存', exact: true });
  try {
    await yuan.open(page);
    await modelsPage(page);
    await expect(dutyText(page, '意图')).toHaveText('未设置');
    await expect(dutyText(page, '意图')).toHaveAttribute('data-tone', 'no');
    await shotTo(RUNS, page, '01-模型页');
    const { background: bg } = await background(page);

    await duty(page, '意图').locator('button.brain-main').click();
    await expect(intent.locator('.thread-sub')).toHaveText('Jev');
    await expect(field('地址')).toHaveValue(bg.intent_url);
    await expect(intent.getByRole('button', { name: '断开', exact: true })).toHaveCount(0);
    await field('模型 ID').fill('jev-1');
    await field('地址').fill(jev.url);
    await field('密钥').fill(JEV_KEY);

    // 密钥不对：core 试一次被拒，原因写在表单上，不存也不走。
    jev.reject = true;
    await save.click();
    await expect(intent.getByRole('alert')).toBeVisible();
    await expect(intent).toBeVisible();
    expect(jev.requests.length).toBeGreaterThan(0);
    await shotTo(RUNS, page, '03-意图-没试通');

    jev.reject = false;
    await save.click();
    await expect(intent).toHaveCount(0);
    await expect(dutyText(page, '意图')).toHaveText('jev-1');
    await expect(dutyText(page, '意图')).not.toHaveAttribute('data-tone', 'no');
    expect(jev.requests.at(-1)).toEqual({ auth: `Bearer ${JEV_KEY}`, model: 'jev-1' });
    expect(await visibleText(page)).not.toContain(JEV_KEY);
    expect((await background(page)).text).not.toContain(JEV_KEY);
    expect([...yuan.keychain]).toEqual([['yuan/jev-key', JEV_KEY]]);

    // 再打开：密钥只显示「已存」；改模型、密钥留空，core 用存着的那把。
    await duty(page, '意图').locator('button.brain-main').click();
    await expect(field('地址')).toHaveValue(jev.url);
    await expect(field('密钥')).toHaveValue('');
    await expect(field('密钥')).toHaveAttribute('placeholder', '已存');
    await field('模型 ID').fill('jev-2');
    await shotTo(RUNS, page, '04-意图');
    await save.click();
    await expect(intent).toHaveCount(0);
    await expect(dutyText(page, '意图')).toHaveText('jev-2');
    expect(jev.requests.at(-1)).toEqual({ auth: `Bearer ${JEV_KEY}`, model: 'jev-2' });

    // 断开：回到没接，重载后也是。
    await duty(page, '意图').locator('button.brain-main').click();
    await intent.getByRole('button', { name: '断开', exact: true }).click();
    await expect(intent).toHaveCount(0);
    await expect(dutyText(page, '意图')).toHaveText('未设置');
    expect(yuan.keychain.size).toBe(0);
    await page.reload();
    await modelsPage(page);
    await expect(dutyText(page, '意图')).toHaveText('未设置');
  } finally {
    await jev.close();
  }
});

test('整理记忆：只有一家时不能点；加了模型后点开换一家，重载还在', async ({ page, yuan }) => {
  await yuan.open(page);
  await modelsPage(page);
  const page2 = page.locator('#settings [data-model-page=consolidate]');
  const only = (await background(page)).background.consolidate;
  expect(only.options).toHaveLength(1);
  await expect(duty(page, '整理记忆').locator('button')).toHaveCount(0);
  await expect(dutyText(page, '整理记忆')).toHaveText(only.options.map(o => o.label));

  await add(page, yuan, { label: '我的模型' });
  const two = (await background(page)).background.consolidate;
  expect(two.options).toHaveLength(2);
  await duty(page, '整理记忆').locator('button.brain-main').click();
  const radios = page2.getByRole('radio');
  await expect(radios).toHaveCount(2);
  await expect(page2.getByRole('radio', { checked: true })).toHaveText(two.options.filter(o => o.id === two.value).map(o => o.label));
  await page2.getByRole('radio', { name: '我的模型', exact: true }).click();
  await expect(page2.getByRole('radio', { name: '我的模型', exact: true })).toHaveAttribute('aria-checked', 'true');
  await shotTo(RUNS, page, '05-整理记忆');
  await backToModels(page);
  await expect(dutyText(page, '整理记忆')).toHaveText('我的模型');
  await page.reload();
  await modelsPage(page);
  await expect(dutyText(page, '整理记忆')).toHaveText('我的模型');

  await openOrder(page);
  await shotTo(RUNS, page, '02-大脑');
});

test.describe('整理记忆挑订阅 CLI', () => {
  test.use({ brainScene: { claude: 'normal', codex: 'normal' } });

  test('提供方里有 Claude；点它出现模型和思考档位，换了分工那行跟着变，重载还在', async ({ page, yuan }) => {
    await yuan.open(page);
    await modelsPage(page);
    await duty(page, '整理记忆').locator('button.brain-main').click();
    const own = page.locator('#settings [data-model-page=consolidate]');
    const providersGroup = own.getByRole('radiogroup', { name: '提供方' });
    await expect(providersGroup.getByRole('radio', { name: /Claude/ })).toHaveCount(1);
    await expect(own.getByRole('radiogroup', { name: '模型' })).toHaveCount(0);

    await providersGroup.getByRole('radio', { name: /Claude/ }).click();
    const models = own.getByRole('radiogroup', { name: '模型' }).getByRole('radio');
    const effort = own.getByRole('group', { name: '思考档位' });
    await expect(models).toHaveText([/^假模型/, /^简单/]);
    await expect(effort).toHaveCount(1);

    await effort.getByRole('button', { name: 'high' }).click();
    await expect(effort.getByRole('button', { name: 'high' })).toHaveAttribute('aria-pressed', 'true');
    await backToModels(page);
    await expect(dutyText(page, '整理记忆')).toHaveText(/^Claude.*假模型.*high/);

    await duty(page, '整理记忆').locator('button.brain-main').click();
    await models.nth(1).click();
    await backToModels(page);
    await expect(dutyText(page, '整理记忆')).toHaveText(/^Claude.*简单/);

    await page.reload();
    await modelsPage(page);
    await expect(dutyText(page, '整理记忆')).toHaveText(/^Claude.*简单/);
  });
});
