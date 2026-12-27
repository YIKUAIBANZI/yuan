import type { Locator, Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, seedPlan } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { addApproval } from '../../core/src/ledger/inbox.ts';
import { addRecent } from '../../core/src/recents/store.ts';
import { createSchedule } from '../../core/src/scheduler/store.ts';
import { propose, activate } from '../../core/src/versions/index.ts';
import { openConfig, openSettings, sectionOf } from './shared.ts';

// 核心里早就有、这一轮才摆上看板的东西：回执、推送审批、计划的重做和修订、日程删除、记忆页、技能版本、一周指标。
const settle = (page: Page) => page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && (a.effect as KeyframeEffect | null)?.pseudoElement?.startsWith('::view-transition')));
async function dock(page: Page, name: '任务') {
  await settle(page);
  const toggle = page.locator(`.chat-head button.head-toggle[aria-label="${name}"]`);
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
}
async function memoryPage(page: Page) {
  await settle(page);
  const who = page.locator('button.who-main');
  if (await who.getAttribute('aria-pressed') !== 'true') await who.click();
  await settle(page);
  const groups = page.locator('#workspace .mem[aria-label=记忆]');
  if (!await groups.isVisible()) {
    await openConfig(page);
    await page.locator('#workspace [data-page=memory]').click();
  }
  await expect(groups).toBeVisible({ timeout: 15000 });
}
const memFile = (yuan: Yuan, file: string) => yuan.writer.readMemory(file);

test('回执：元记下一句偏好后，那一轮回话下面有一行「已记住」', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ toolCalls: [{ name: 'remember', arguments: { text: '回话要短，先说结论' } }] }, { text: '好，先说结论。' });
  await yuan.send(page, '以后回我话短一点，先说结论');
  const receipt = page.locator('p.msg-receipt[data-kind=remember]');
  await expect(receipt).toHaveCount(1, { timeout: 20000 });
  await expect(receipt).toContainText('已记住');
  await page.reload();
  await expect(page.locator('p.msg-receipt[data-kind=remember]')).toHaveCount(1, { timeout: 15000 });
});

test('推送审批卡：推到哪、敏感文件、删除、元替你定的、改动统计都在卡上', async ({ page, yuan }) => {
  await yuan.open(page);
  await yuan.dispatch(page, '推送审批任务');
  const { ticket_id } = yuan.ledger.db.prepare('SELECT ticket_id FROM assignments LIMIT 1').get() as { ticket_id: string };
  addApproval(yuan.ledger, ticket_id, 'worker_permission', {
    action: 'push',
    request: { toolCall: { title: 'Bash', rawInput: { command: 'git push origin yuan/review' } } },
    push: {
      remote: 'origin', remote_url: 'git@example.com:demo/app.git', ref: 'refs/heads/yuan/review', sha: 'a'.repeat(40), base: 'b'.repeat(40),
      review: [
        { kind: 'sensitive_added', items: ['config/.env.production'] },
        { kind: 'deleted', items: ['docs/old-notes.md', 'scripts/legacy.sh'] },
        { kind: 'delegations', items: [{ question: '分支叫什么', answer: 'yuan/review', status: 'answered' }] },
        { kind: 'diffstat', text: ' src/a.ts | 12 ++++\n 1 file changed, 12 insertions(+)' },
      ],
    },
  });
  await page.reload();
  await page.getByLabel('工人任务：推送审批任务', { exact: true }).click();
  const thread = page.getByRole('region', { name: '任务详情：推送审批任务', exact: true });
  await expect(thread).toBeVisible({ timeout: 15000 });
  const card = thread.locator('[data-inbox-kind=approval]').filter({ hasText: '请求推送' });
  const review = card.locator('.push-review');
  await expect(review).toBeVisible();
  await expect(review.locator('p.push-dest[aria-label=推到]')).toContainText('origin');
  await expect(review.locator('p.push-dest[aria-label=推到]')).toContainText('yuan/review');
  await expect(review.locator('section.push-section[data-section=sensitive_added]')).toContainText('config/.env.production');
  const deleted = review.locator('section.push-section[data-section=deleted]');
  await expect(deleted).toContainText('docs/old-notes.md');
  await expect(deleted).toContainText('scripts/legacy.sh');
  const decided = review.locator('section.push-section[data-section=delegations]');
  await expect(decided.locator('li.push-ask')).toHaveCount(1);
  await expect(decided.locator('.push-answer')).toContainText('yuan/review');
  await expect(review.locator('pre.push-stat[data-section=diffstat]')).toContainText('1 file changed');
});

test('推送审批卡：没有敏感文件、没有删除时这两块不画', async ({ page, yuan }) => {
  await yuan.open(page);
  await yuan.dispatch(page, '干净的推送');
  const { ticket_id } = yuan.ledger.db.prepare('SELECT ticket_id FROM assignments LIMIT 1').get() as { ticket_id: string };
  addApproval(yuan.ledger, ticket_id, 'worker_permission', {
    action: 'push',
    request: { toolCall: { title: 'Bash', rawInput: { command: 'git push origin yuan/clean' } } },
    push: { remote: 'origin', remote_url: 'git@example.com:demo/app.git', ref: 'refs/heads/yuan/clean', sha: 'c'.repeat(40), base: 'd'.repeat(40), review: [{ kind: 'diffstat', text: ' 1 file changed' }] },
  });
  await page.reload();
  await page.getByLabel('工人任务：干净的推送', { exact: true }).click();
  const card = page.getByRole('region', { name: '任务详情：干净的推送', exact: true }).locator('[data-inbox-kind=approval]').filter({ hasText: '请求推送' });
  await expect(card.locator('.push-review')).toBeVisible({ timeout: 15000 });
  await expect(card.locator('section.push-section')).toHaveCount(0);
  await expect(card.locator('pre.push-stat')).toBeVisible();
});

test('计划页：打回重做的那一步有「重做」，没做完的步骤写着验收预期，改过的计划有「修订」', async ({ page, yuan }) => {
  const id = seedPlan(yuan.ledger, '修订验收计划', ['passed', 'running', 'pending']);
  const at = new Date().toISOString();
  yuan.ledger.db.prepare('UPDATE plan_steps SET redo_of=? WHERE id=?').run('tk-old', `${id}-s2`);
  yuan.ledger.db.prepare("UPDATE plans SET rev=2 WHERE id=?").run(id);
  yuan.ledger.db.prepare("INSERT INTO plan_revisions (op_id,plan_id,rev,turn_id,reason,diff,at) VALUES (?,?,2,'turn-e2e-plan',?,'{}',?)").run(`rev-${id}`, id, '第二步要先跑测试', at);
  await yuan.open(page);
  await dock(page, '任务');
  await page.locator('#workspace button[data-row-plan]').filter({ hasText: '修订验收计划' }).click();
  const plan = page.locator('#workspace section.plan-page[aria-label=修订验收计划]');
  await expect(plan).toBeVisible();
  const steps = plan.locator('li.plan-step');
  await expect(steps).toHaveCount(3);
  await expect(steps.nth(0).locator('.plan-tag')).toHaveCount(0);
  await expect(steps.nth(1).locator('.plan-tag')).toHaveText('重做');
  await expect(steps.nth(2).locator('.plan-tag')).toHaveCount(0);
  // 做完的步骤不再写预期；没做完的写。
  await expect(steps.nth(0).locator('.plan-expect')).toHaveCount(0);
  await expect(steps.nth(1).locator('.plan-expect')).toHaveText('第2步做完');
  await expect(steps.nth(2).locator('.plan-expect')).toHaveText('第3步做完');
  const revs = plan.locator('section.ws-group[aria-label=修订] li.plan-rev');
  await expect(revs).toHaveCount(1);
  await expect(revs.first()).toHaveAttribute('data-rev', '2');
  await expect(revs.first()).toContainText('第 2 版');
  await expect(revs.first().locator('.plan-rev-why')).toHaveText('第二步要先跑测试');
});

test('计划页：没改过的计划没有「修订」', async ({ page, yuan }) => {
  seedPlan(yuan.ledger, '一版到底', ['running', 'pending']);
  await yuan.open(page);
  await dock(page, '任务');
  await page.locator('#workspace button[data-row-plan]').filter({ hasText: '一版到底' }).click();
  await expect(page.locator('#workspace section.plan-page[aria-label=一版到底]')).toBeVisible();
  await expect(page.locator('#workspace section.ws-group[aria-label=修订]')).toHaveCount(0);
});

test('日程详情：删除要点两下，取消能退回；删掉后列表里没这一条', async ({ page, yuan }) => {
  const soon = new Date(Date.now() + 3 * 3600_000).toISOString();
  const made = createSchedule(yuan.ledger, { name: '交电费', kind: 'once', cron: null, at: soon, prompt: '提醒我交电费', next_at: soon }, new Date());
  await yuan.open(page);
  await dock(page, '任务');
  await settle(page);
  const tab = page.locator('#workspace .ws-tabs').getByRole('button', { name: '定时', exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-pressed', 'true');
  await page.locator(`button.ws-row[data-schedule=${made.id}]`).click();
  const detail = page.locator('#workspace section.sched-detail[aria-label=交电费]');
  await expect(detail).toBeVisible();
  const confirm = detail.locator('p.confirm-inline[role=group][aria-label=确认删除]');
  await expect(confirm).toHaveCount(0);
  await detail.locator('.sched-delete button').first().click();
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(yuan.ledger.db.prepare('SELECT COUNT(*) n FROM schedules WHERE id=? AND deleted_at IS NULL').get(made.id)).toEqual({ n: 1 });
  await detail.locator('.sched-delete button').first().click();
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(detail).toHaveCount(0, { timeout: 15000 });
  await expect(page.locator(`button.ws-row[data-schedule=${made.id}]`)).toHaveCount(0);
  expect(yuan.ledger.db.prepare('SELECT COUNT(*) n FROM schedules WHERE id=? AND deleted_at IS NULL').get(made.id)).toEqual({ n: 0 });
});

test('记忆页：页脚有占用条；档案和偏好空着也能直接写', async ({ page, yuan }) => {
  await yuan.open(page);
  await memoryPage(page);
  const memory = page.locator('#workspace .mem[aria-label=记忆]');
  await expect(memory.locator('section.mem-usage[aria-label=记忆占用]')).toBeVisible();
  await expect(memory.locator('section.mem-usage .progress-bar')).toBeVisible();
  for (const label of ['档案', '偏好']) await expect(memory.getByRole('textbox', { name: `${label} 内容` })).toBeEditable();
});

test('记忆页·近期：三条各自带日子、提醒、近况；收起都让那一条消失', async ({ page, yuan }) => {
  const now = new Date();
  const day = new Date(now.getTime() + 2 * 86400_000);
  const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  const a = addRecent(yuan.ledger, { text: '周五交开题报告', topic: '学校', date, time: '15:00', source: 'owner', srcEventIds: [], timezone: 'Asia/Shanghai', now });
  const b = addRecent(yuan.ledger, { text: '给老师回邮件', remindAt: new Date(now.getTime() + 5 * 3600_000), source: 'yuan', srcEventIds: [], timezone: 'Asia/Shanghai', now });
  const c = addRecent(yuan.ledger, { text: '最近在忙秋招', source: 'yuan', srcEventIds: [], timezone: 'Asia/Shanghai', now });
  await yuan.open(page);
  await memoryPage(page);
  const group = page.locator('#workspace section.ws-group[aria-label=近期]');
  await expect(group.locator('li[data-recent]')).toHaveCount(3);
  await expect(group.locator(`li[data-recent=${a.id}] .ws-row-sub`)).toContainText('15:00');
  await expect(group.locator(`li[data-recent=${a.id}] .ws-row-sub`)).toContainText('学校');
  await expect(group.locator(`li[data-recent=${b.id}] .ws-row-sub`)).toContainText('提醒');
  await expect(group.locator(`li[data-recent=${c.id}] .ws-row-sub`)).toHaveCount(0);
  await group.locator(`li[data-recent=${a.id}]`).hover();
  await group.locator(`li[data-recent=${a.id}]`).getByRole('button', { name: '收起', exact: true }).click();
  await expect(group.locator(`li[data-recent=${a.id}]`)).toHaveCount(0);
  await group.locator(`li[data-recent=${c.id}]`).hover();
  await group.locator(`li[data-recent=${c.id}]`).getByRole('button', { name: '收起', exact: true }).click();
  await expect(group.locator(`li[data-recent=${c.id}]`)).toHaveCount(0);
  await expect(group.locator('li[data-recent]')).toHaveCount(1);
  await page.reload();
  await memoryPage(page);
  await expect(page.locator('#workspace section.ws-group[aria-label=近期] li[data-recent]')).toHaveCount(1);
});

/** 在这一份的末尾添一条。 */
async function addLine(page: Page, box: Locator, text: string) {
  await box.click();
  await page.keyboard.press('ControlOrMeta+End'); await page.keyboard.press('ControlOrMeta+ArrowDown');
  await page.keyboard.press('Enter'); await page.keyboard.insertText(text);
}

test('记忆页·手改：在偏好末尾回车写一条，离手才存，原来的字一个没动', async ({ page, yuan }) => {
  await yuan.open(page);
  await memoryPage(page);
  const editor = page.locator('#workspace section[data-memfile="preferences.md"]');
  const box = editor.getByRole('textbox', { name: '偏好 内容' });
  const before = memFile(yuan, 'preferences.md').text;
  await addLine(page, box, '手写的一条偏好：咖啡不加糖');
  expect(memFile(yuan, 'preferences.md').text).toBe(before);
  await box.blur();
  await expect(page.locator('#workspace .save-state')).toHaveText('已保存', { timeout: 15000 });
  // 原来的一个字没动，只多了这一条。
  expect(memFile(yuan, 'preferences.md').text.trimEnd()).toBe(`${before.trimEnd()}\n- 手写的一条偏好：咖啡不加糖`);
  await page.getByRole('button', { name: '返回资料', exact: true }).click();
  await page.locator('#workspace [data-page=memory]').click();
  await expect(box).toContainText('咖啡不加糖', { timeout: 15000 });
});

test('记忆页·手改：别处先改了磁盘，存的时候出现两个选择；用磁盘上的就换成新的', async ({ page, yuan }) => {
  await yuan.open(page);
  await memoryPage(page);
  const editor = page.locator('#workspace section[data-memfile="preferences.md"]');
  const box = editor.getByRole('textbox', { name: '偏好 内容' });
  await expect(box).toBeVisible();
  const base = memFile(yuan, 'preferences.md');
  await addLine(page, box, '我这边写的');
  yuan.writer.replaceMemory('preferences.md', base.hash, `${base.text.trimEnd()}\n- 磁盘上先写的\n`);
  await box.blur();
  const note = editor.locator('p.disk-note');
  await expect(note).toBeVisible({ timeout: 15000 });
  await expect(note).toContainText('磁盘上的更新');
  await expect(note.getByRole('button', { name: '用磁盘上的', exact: true })).toBeVisible();
  await expect(note.getByRole('button', { name: '用我的', exact: true })).toBeVisible();
  await note.getByRole('button', { name: '用磁盘上的', exact: true }).click();
  await expect(note).toHaveCount(0);
  await expect(box).toContainText('磁盘上先写的');
  await expect(box).not.toContainText('我这边写的');
});

test('记忆页·手改：冲突时选「用我的」，我的盖过磁盘上的', async ({ page, yuan }) => {
  await yuan.open(page);
  await memoryPage(page);
  const editor = page.locator('#workspace section[data-memfile="preferences.md"]');
  const box = editor.getByRole('textbox', { name: '偏好 内容' });
  await expect(box).toBeVisible();
  const base = memFile(yuan, 'preferences.md');
  await addLine(page, box, '我这边写的');
  yuan.writer.replaceMemory('preferences.md', base.hash, `${base.text.trimEnd()}\n- 磁盘上先写的\n`);
  await box.blur();
  const note = editor.locator('p.disk-note');
  await expect(note).toBeVisible({ timeout: 15000 });
  await note.getByRole('button', { name: '用我的', exact: true }).click();
  await expect(note).toHaveCount(0, { timeout: 15000 });
  await expect.poll(() => memFile(yuan, 'preferences.md').text).toContain('我这边写的');
});

test('记忆页·手改：机器忙、换页那一帧来得晚，已经点进输入框打字的焦点不被抢走', async ({ page, yuan }) => {
  // 只拖慢点开编辑器之后的帧：换页后落焦点那一下晚 400ms 才到。
  await page.addInitScript(() => {
    const raf = window.requestAnimationFrame.bind(window); const caf = window.cancelAnimationFrame.bind(window);
    window.requestAnimationFrame = cb => (window as { slow?: boolean }).slow ? window.setTimeout(() => raf(cb), 400) : raf(cb);
    window.cancelAnimationFrame = id => { window.clearTimeout(id); caf(id); };
  });
  await yuan.open(page);
  await memoryPage(page);
  await page.getByRole('button', { name: '返回资料', exact: true }).click();
  await page.evaluate(() => { (window as { slow?: boolean }).slow = true; });
  await page.locator('#workspace [data-page=memory]').click();
  const box = page.getByRole('textbox', { name: '偏好 内容' });
  await expect(box).toBeVisible();
  await addLine(page, box, '刚打的字');
  await page.waitForTimeout(700);
  await expect(box).toBeFocused();
});

function seedSkill(yuan: Yuan, name: string) {
  const body = (n: number) => `---\nname: ${name}\ndescription: 每周一汇总上周做了什么\n---\n第 ${n} 版的正文。\n`;
  const folder = join(yuan.data, 'skills', name);
  mkdirSync(folder, { recursive: true });
  const artifact = `skill:${name}` as const;
  const v1 = propose(yuan.ledger, { artifact, body: body(1), author: 'owner', reason: '首版' });
  activate(yuan.ledger, artifact, v1, 'live');
  const v2 = propose(yuan.ledger, { artifact, body: body(2), author: 'yuan', reason: '加上按项目归类' });
  activate(yuan.ledger, artifact, v2, 'live');
  const v3 = propose(yuan.ledger, { artifact, body: body(3), author: 'dream', reason: '去掉重复步骤' });
  activate(yuan.ledger, artifact, v3, 'live');
  writeFileSync(join(folder, 'SKILL.md'), body(3));
}

test('技能版本：展开一个有三版的技能，看见版本列表；退回到旧版要确认，退回后多出一版', async ({ page, yuan }) => {
  seedSkill(yuan, 'weekly-recap');
  await yuan.open(page);
  await openSettings(page, 'skills');
  const item = sectionOf(page, 'skills').locator('li.skill-item[data-skill=weekly-recap]');
  await expect(item).toBeVisible({ timeout: 15000 });
  await item.locator('button.skill-main').click();
  const versions = item.locator('section.skill-versions[aria-label=版本]');
  await expect(versions).toBeVisible();
  await expect(versions.locator('li.skill-ver')).toHaveCount(3);
  await expect(versions.locator('li.skill-ver[data-version="3"]')).toHaveAttribute('data-state', 'live');
  await expect(versions.locator('li.skill-ver[data-version="3"] button')).toHaveCount(0);
  await expect(versions.locator('li.skill-ver[data-version="1"] .skill-ver-why')).toHaveText('首版');
  await versions.getByRole('button', { name: '退回到 v1', exact: true }).click();
  await versions.getByRole('button', { name: '取消', exact: true }).click();
  await expect(versions.locator('li.skill-ver')).toHaveCount(3);
  await versions.getByRole('button', { name: '退回到 v1', exact: true }).click();
  await versions.getByRole('group', { name: '确认退回', exact: true }).getByRole('button', { name: '退回', exact: true }).click();
  await expect(versions.locator('li.skill-ver')).toHaveCount(4, { timeout: 15000 });
  await expect(versions.locator('li.skill-ver[data-version="4"]')).toHaveAttribute('data-state', 'live');
  await expect(versions.locator('li.skill-ver[data-version="3"]')).not.toHaveAttribute('data-state', 'live');
});

test('技能版本：只有一版的技能不画版本列表', async ({ page, yuan }) => {
  const folder = join(yuan.data, 'skills', 'one-shot');
  mkdirSync(folder, { recursive: true });
  const body = '---\nname: one-shot\ndescription: 只有一版\n---\n正文。\n';
  writeFileSync(join(folder, 'SKILL.md'), body);
  const v = propose(yuan.ledger, { artifact: 'skill:one-shot', body, author: 'owner', reason: '首版' });
  activate(yuan.ledger, 'skill:one-shot', v, 'live');
  await yuan.open(page);
  await openSettings(page, 'skills');
  const item = sectionOf(page, 'skills').locator('li.skill-item[data-skill=one-shot]');
  await expect(item).toBeVisible({ timeout: 15000 });
  await item.locator('button.skill-main').click();
  await expect(item.locator('.skill-body')).toBeVisible();
  await expect(item.locator('section.skill-versions')).toHaveCount(0);
});

test('用量·一周指标：本周有表、没有「下一周」；往前翻一周标题变日期、能翻回来', async ({ page, yuan }) => {
  await yuan.open(page);
  await openSettings(page, 'usage');
  await sectionOf(page, 'usage').getByRole('group', { name: '查看内容' }).getByRole('button', { name: '周报', exact: true }).click();
  const week = sectionOf(page, 'usage').locator('section.week-metrics[aria-label=一周指标]');
  await expect(week).toBeVisible({ timeout: 15000 });
  await expect(week).toContainText('这一周');
  await expect(week.locator('table.week-table tr[data-metric]').first()).toBeVisible({ timeout: 15000 });
  expect(await week.locator('table.week-table tr[data-metric]').count()).toBeGreaterThanOrEqual(3);
  await expect(week.getByRole('button', { name: '下一周', exact: true })).toHaveCount(0);
  await week.getByRole('button', { name: '上一周', exact: true }).click();
  await expect(week).not.toContainText('这一周');
  await expect(week).toContainText(/\d\d-\d\d – \d\d-\d\d/);
  await expect(week.locator('table.week-table tr[data-metric]').first()).toBeVisible({ timeout: 15000 });
  await expect(week.getByRole('button', { name: '下一周', exact: true })).toBeVisible();
  await week.getByRole('button', { name: '下一周', exact: true }).click();
  await expect(week).toContainText('这一周');
  await expect(week.getByRole('button', { name: '下一周', exact: true })).toHaveCount(0);
});
