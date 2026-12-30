import { test, expect, type Yuan } from './fixture.ts';
import { present } from '../../core/test/helpers.ts';
import { recordChoices } from '../../core/src/ledger/worker-choices.ts';

// 元问完给两三个答法：气泡里看不到 [[ ]]，下面一排钮，点了就是主人回的那句；主人回了，钮收起。
const ASK = '那不勒斯巡礼攻略写好了，9 个地点按剧情排了顺序。要不要接着查机票和签证？\n[[查机票和签证]] [[先放着]]';

test('答案后面跟着参考来源：还是按钮，来源留在气泡里', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: 'OpenCode 发了 v2.6.7。要不要升？\n\n[[直接帮我升到 2.6.7]] [[细看看这次改了什么]] [[先不升]]\n\n参考来源：\nReleases · GitHub\nhttps://github.com/anomalyco/opencode/releases' });
  await yuan.send(page, 'OpenCode 有新版吗');
  const ask = page.locator('article.msg-yuan').filter({ hasText: '要不要升' });
  await expect(ask.getByRole('group', { name: '选一个回' }).getByRole('button')).toHaveText(['直接帮我升到 2.6.7', '细看看这次改了什么', '先不升'], { timeout: 20000 });
  await expect(ask.locator('.msg-text')).toContainText('参考来源');
  await expect(ask.locator('.msg-text')).not.toContainText('[[');
});

test('答案按钮：只挂在最新一句下面，点了发出原话，回了就收起；刷新不变', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ text: ASK }, { text: '好，我去查。' });

  await yuan.send(page, '攻略写好了吗');
  const ask = page.locator('article.msg-yuan').filter({ hasText: '那不勒斯巡礼攻略写好了' });
  const buttons = ask.getByRole('group', { name: '选一个回' }).getByRole('button');
  await expect(buttons).toHaveText(['查机票和签证', '先放着'], { timeout: 20000 });
  expect(await ask.locator('.msg-text').first().innerText()).not.toContain('[[');

  await page.reload();
  await expect(buttons).toHaveText(['查机票和签证', '先放着'], { timeout: 20000 });

  await buttons.first().focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('article.msg-banz').filter({ hasText: '查机票和签证' })).toHaveCount(1, { timeout: 20000 });
  await expect(page.getByRole('group', { name: '选一个回' })).toHaveCount(0);
  await expect(page.locator('article.msg-yuan').filter({ hasText: '好，我去查。' })).toHaveCount(1, { timeout: 20000 });
  await expect(page.getByRole('group', { name: '选一个回' })).toHaveCount(0);
});

/** 账本里摆一张在跑的票，工人不起。 */
function running(yuan: Yuan) {
  const ticket = yuan.tickets.dispatch('choice-e2e', { title: '下载页', goal: '本地替身验收', repo: null, worker: 'claude-code', threadId: 'thr-main', nodeId: 'test' });
  const assignment = present(yuan.tickets.latest(ticket.id));
  yuan.tickets.setState(ticket.id, 'running', null);
  yuan.tickets.transition(assignment.id, 'starting'); yuan.tickets.transition(assignment.id, 'running');
  yuan.ledger.db.prepare("UPDATE effects SET status='done' WHERE kind='start_assignment' AND json_extract(payload,'$.ticketId')=?").run(ticket.id);
  return ticket;
}

// 工人先做了再说一声的：不拦接口，账本里记一条，气泡和按钮都由 core 和看板自己出。
test('先做了再说一声：不是最后一句钮也在；点了账本里是带引用回那句的主人话，钮收起、气泡还在', async ({ page, yuan }) => {
  const ticket = running(yuan);
  await yuan.open(page);
  expect(recordChoices(yuan.ledger, present(yuan.tickets.get(ticket.id)), [{ did: '列表按时间排了，没按名称', why: '你多半找最近的', instead: '改成按名称' }], true)).toBe(true);

  const ask = page.locator('article.msg-yuan').filter({ hasText: '列表按时间排了' });
  yuan.llm.plan.push({ text: '周六多云。' });
  await yuan.send(page, '周六天气怎么样');
  await expect(page.locator('article.msg-yuan').filter({ hasText: '周六多云' })).toBeVisible({ timeout: 30_000 });
  await expect(ask).toBeVisible({ timeout: 30_000 });
  await page.reload();
  const button = ask.getByRole('group', { name: '选一个回' }).getByRole('button', { name: '改成按名称' });
  await expect(button).toBeVisible();
  await expect(ask.locator('[data-message-text]')).not.toContainText('[[');
  const askId = present(await ask.getAttribute('data-message-id'));
  // 任务名挂在气泡上面、不带状态，正文不再说；引给元看的那句还带着。
  await expect(ask.locator('.msg-ticket')).toHaveText('下载页');
  await expect(ask.locator('[data-message-text]')).not.toContainText('下载页');
  const quoted = '「下载页」：' + (await ask.locator('[data-message-text]').innerText()).replace(/\s+/g, ' ').trim();

  // 再聊一句，把它顶到上面：钮还在。
  yuan.llm.plan.push({ text: '记下了。' });
  await yuan.send(page, '记一下带冲锋衣');
  await expect(page.locator('article.msg-yuan').filter({ hasText: '记下了。' })).toBeVisible({ timeout: 30_000 });
  await expect(button).toBeVisible();

  // 框里打着一半的字不动。
  const box = page.getByRole('combobox', { name: '写给元的消息', exact: true });
  await box.fill('打到一半');
  yuan.llm.plan.push({ text: '好，改成按名称。' });
  await button.click();
  await expect(button).toHaveCount(0);
  await expect(box).toHaveValue('打到一半');
  await expect(ask).toBeVisible();
  const mine = page.locator('article.msg-banz').last();
  await expect(mine.locator('.msg-quote')).toContainText('列表按时间排了');
  await expect(mine).toContainText('改成按名称');

  // 账本里是主人的来话：引着那句，回的就是那句。
  const heard = () => (yuan.ledger.db.prepare("SELECT body FROM inbound WHERE source<>'report' AND body LIKE '%改成按名称%'").pluck().all() as string[]);
  await expect.poll(() => heard().length).toBe(1);
  const served = () => page.evaluate(async () => ((await (await fetch('/api/messages')).json()) as { messages: { actor: string; text: string; reply_to?: string }[] }).messages.filter(m => m.actor === 'banz').at(-1));
  await expect.poll(served).toMatchObject({ text: `\n> ${quoted}\n\n改成按名称`, reply_to: askId });

  // 别处露的也是主人自己说的那几个字（对话跳转的圆点）；刷新后照旧没钮。
  await expect(page.getByRole('navigation', { name: '对话跳转' }).locator('button:has(span)').last()).toHaveAccessibleName(/^(?!.*列表按时间).*改成按名称$/);
  await expect(page.locator('article.msg-yuan').filter({ hasText: '好，改成按名称。' })).toBeVisible({ timeout: 30_000 });
  await page.reload();
  await expect(ask).toBeVisible();
  await expect(page.getByRole('group', { name: '选一个回' })).toHaveCount(0);
});

test('一句里有两处改法：点一颗只收那一颗，自己打字回了这句就全收', async ({ page, yuan }) => {
  const ticket = running(yuan);
  await yuan.open(page);
  recordChoices(yuan.ledger, present(yuan.tickets.get(ticket.id)), [
    { did: '常见问题默认全部收起', why: '一屏能扫完', instead: '改成全部展开' }, { did: '费用放在最后', why: '', instead: '费用提到最前' }], true);
  recordChoices(yuan.ledger, present(yuan.tickets.get(ticket.id)), [
    { did: '微信放在最前', why: '', instead: '地址提到最前' }, { did: '不放地图', why: '', instead: '加上地图' }], true);
  const bubble = (text: string) => page.locator('article.msg-yuan').filter({ hasText: text });
  const picks = (text: string) => bubble(text).getByRole('group', { name: '选一个回' }).getByRole('button');
  // 汇报要等元空下来才说：先聊一句。
  yuan.llm.plan.push({ text: '周六多云。' });
  await yuan.send(page, '周六天气怎么样');
  await expect(picks('默认全部收起')).toHaveText(['改成全部展开', '费用提到最前'], { timeout: 30_000 });
  await expect(picks('微信放在最前')).toHaveText(['地址提到最前', '加上地图'], { timeout: 30_000 });

  yuan.llm.plan.push({ text: '好，全部展开。' });
  await picks('默认全部收起').first().click();
  await expect(picks('默认全部收起')).toHaveText(['费用提到最前']);
  await expect(page.locator('article.msg-yuan').filter({ hasText: '好，全部展开。' })).toBeVisible({ timeout: 30_000 });
  await page.reload();
  await expect(picks('默认全部收起')).toHaveText(['费用提到最前']);
  yuan.llm.plan.push({ text: '好，费用提前。' });
  await picks('默认全部收起').click();
  await expect(picks('默认全部收起')).toHaveCount(0);
  await expect(page.locator('article.msg-yuan').filter({ hasText: '好，费用提前。' })).toBeVisible({ timeout: 30_000 });

  await bubble('微信放在最前').hover();
  await bubble('微信放在最前').getByRole('button', { name: '回复' }).click();
  yuan.llm.plan.push({ text: '好，先不动。' });
  await yuan.send(page, '两处都先这样');
  await expect(picks('微信放在最前')).toHaveCount(0);
  await expect(bubble('不放地图')).toBeVisible();
});
