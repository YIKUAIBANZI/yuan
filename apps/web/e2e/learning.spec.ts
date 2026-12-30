import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { openConfig, openSettings, sectionOf } from './shared.ts';
import { proposeTaste } from '../../core/src/taste/store.ts';
import { signal } from '../../core/src/feedback/index.ts';
import { learn } from '../../core/src/dream/learned.ts';
import { propose } from '../../core/src/versions/index.ts';
import { recordSkillEvent, recordSkillVersion } from '../../core/src/agent/skills.ts';

// 看板的「学」：口味、整理的撤、技能的试用和提议。数据直接写进夹具的账本和数据目录，界面照真的读。
const SHOTS = join(homedir(), 'runs/yuan/learning/shots');
mkdirSync(SHOTS, { recursive: true });

const settle = (page: Page) => page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && (a.effect as KeyframeEffect | null)?.pseudoElement?.startsWith('::view-transition')));
async function openMemory(page: Page) {
  await settle(page);
  // 刷新后记忆页还开着。
  if (await page.locator('#workspace .mem[aria-label=记忆]').isVisible()) return;
  const toggle = page.locator('button.who-main');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await settle(page);
  await openConfig(page);
  await page.locator('#workspace [data-page=memory]').click();
  await expect(page.locator('#workspace .mem[aria-label=记忆]')).toBeVisible({ timeout: 15000 });
}
const tasteGroup = (page: Page) => page.locator('#workspace section[aria-label=口味]');
const undoBtn = (page: Page) => page.locator('#workspace button[data-undo]');

// 口味：生效的要三件不同的事，观察的两件。
function seedTaste(yuan: Yuan) {
  const original = yuan.writer.user('过程不用写');
  yuan.ledger.recordUser(original);
  const eventId = original.event_id;
  const at = new Date().toISOString();
  const ev = (ep: string, quote: string, withEvent = false) => ({
    episodeId: ep, quote, at, eventId: withEvent ? eventId : null,
    signalId: signal(yuan.ledger, { episodeId: ep, targetKind: 'reply', targetId: `turn-${ep}`, signal: 'correct', at }),
  });
  proposeTaste(yuan.ledger, { domain: 'communication', rule: '回话先给结论再讲理由', evidence: [ev('ep-a', '别绕，先说结果'), ev('ep-b', '结论呢'), ev('ep-c', '先给结论')] });
  proposeTaste(yuan.ledger, { domain: 'work', rule: '汇报里不列过程', evidence: [ev('ep-d', '过程不用写', true), ev('ep-e', '只要结果')] });
}

test.describe('口味', () => {
  test('没有口味时不画「口味」组', async ({ page, yuan }) => {
    await yuan.open(page);
    await openMemory(page);
    await expect(page.locator('#workspace .mem[aria-label=记忆]').getByText('线索验收').first()).toBeVisible();
    await expect(tasteGroup(page)).toHaveCount(0);
  });

  test('生效的在前、观察的写进度；点开看原话；否决后刷新还是没有', async ({ page, yuan }) => {
    seedTaste(yuan);
    await yuan.open(page);
    await openMemory(page);
    const rows = tasteGroup(page).locator('.mem-row[data-taste]');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toHaveAttribute('data-status', 'active');
    await expect(rows.nth(0)).toContainText('回话先给结论再讲理由');
    await expect(rows.nth(1)).toHaveAttribute('data-status', 'candidate');
    await expect(rows.nth(1)).toContainText('汇报里不列过程');
    await expect(rows.nth(1)).toContainText('观察中 2/3');
    await expect(rows.nth(0)).not.toContainText('观察中');

    await rows.nth(1).locator('button.mem-main').click();
    await expect(rows.nth(1).locator('.mem-quote').first()).toBeVisible();
    await expect(rows.nth(1)).toContainText('过程不用写');
    await expect(rows.nth(1)).toContainText('只要结果');
    await expect(rows.nth(1).getByRole('button', { name: '回到原话', exact: true })).toHaveCount(1);

    await rows.nth(1).getByRole('button', { name: '否决', exact: true }).click();
    await expect(rows).toHaveCount(1);
    await expect(tasteGroup(page)).not.toContainText('汇报里不列过程');
    await page.reload();
    await openMemory(page);
    await expect(tasteGroup(page).locator('.mem-row[data-taste]')).toHaveCount(1);
    await expect(tasteGroup(page)).toContainText('回话先给结论再讲理由');
    await expect(tasteGroup(page)).not.toContainText('汇报里不列过程');
  });
});

// 整理：做一次整理提交，记账、记进度、记一行可撤的学到。
function seedConsolidation(yuan: Yuan) {
  const { writer, ledger } = yuan;
  writer.ensureMemoryRepo();
  const before = writer.readMemory('preferences.md');
  const u = writer.user('默认中文');
  ledger.recordUser(u);
  const run = { id: `run-${u.event_id}`, device_id: 'mac', day: '2026-11-20', variant: 'purpose' as const, model: 'm', from_seq: 1, to_seq: 1, event_ids: [u.event_id], started_at: '2026-11-20T00:00:00Z', finished_at: '2026-11-20T00:01:00Z' };
  const { commit } = writer.applyMemoryBatch([{ file: 'preferences.md', baseHash: before.hash, ops: [{ type: 'add', section: '偏好', status: 'stated', text: '整理加的这一条', src: [u.event_id], at: '2026-11-20' }] }],
    { by: 'yuan', message: 'consolidate: purpose 2026-11-20', srcEventIds: [u.event_id], run });
  ledger.db.prepare("INSERT INTO consolidation_runs(id,device_id,day,variant,model,status,from_seq,to_seq,commit_sha,event_ids,started_at,finished_at) VALUES(?,?,?,?,?,'ok',1,1,?,?,?,?)")
    .run(run.id, run.device_id, run.day, run.variant, run.model, commit, JSON.stringify([u.event_id]), run.started_at, run.finished_at);
  learn(ledger, { kind: 'memory_consolidated', artifact: `memory:${commit}`, line: '整理了记忆：新记 1 条', action: 'undo' });
  return commit;
}
const markConsolidatedAt = (yuan: Yuan) => {
  const device = 'mac';
  yuan.ledger.db.prepare('INSERT INTO memory_progress(device_id,last_consolidated_seq,last_consolidated_at) VALUES(?,?,?) ON CONFLICT(device_id) DO UPDATE SET last_consolidated_at=excluded.last_consolidated_at').run(device, 1, new Date().toISOString());
};

test.describe('整理的撤', () => {
  test('没有可撤的整理时没有「撤」', async ({ page, yuan }) => {
    await yuan.open(page);
    await openMemory(page);
    await expect(page.locator('#workspace').getByText('线索验收').first()).toBeVisible();
    await expect(undoBtn(page)).toHaveCount(0);
  });

  test('点撤先问；取消不变；确认后整理加的那条没了、撤也没了', async ({ page, yuan }) => {
    seedTaste(yuan);
    seedConsolidation(yuan);
    markConsolidatedAt(yuan);
    await yuan.open(page);
    await openMemory(page);
    const added = page.locator('#workspace .mem[aria-label=记忆]').getByText('整理加的这一条');
    await expect(added).toBeVisible();
    await expect(undoBtn(page)).toBeVisible();
    await expect(undoBtn(page)).toHaveText('撤销');

    // 展开一条口味再截图：记忆页顶上有「撤」，口味里点开一条。
    await tasteGroup(page).locator('.mem-row[data-taste]').nth(1).locator('button.mem-main').click();
    await expect(tasteGroup(page).locator('.mem-quote').first()).toBeVisible();
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(SHOTS, '1-记忆页-口味与撤.png') });

    await undoBtn(page).click();
    const ask = page.getByRole('group', { name: '确认撤回整理', exact: true });
    await expect(ask).toContainText('撤销这次整理？');
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(SHOTS, '2-撤的原地确认.png') });
    await ask.getByRole('button', { name: '取消', exact: true }).click();
    await expect(ask).toHaveCount(0);
    await expect(undoBtn(page)).toBeVisible();
    await expect(added).toBeVisible();

    await undoBtn(page).click();
    await ask.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(added).toHaveCount(0);
    await expect(undoBtn(page)).toHaveCount(0);
    await page.reload();
    await openMemory(page);
    await expect(page.locator('#workspace .mem[aria-label=记忆]').getByText('整理加的这一条')).toHaveCount(0);
    await expect(undoBtn(page)).toHaveCount(0);
  });
});

// 技能：放一个元学的技能（盘上一份 SKILL.md、账本里一版 live）。
const skillText = (name: string, line: string) => `---\nname: ${name}\ndescription: ${name}的做法\nauthor: yuan\ncreated: 2026-11-20T00:00:00.000Z\n---\n${line}\n`;
function seedSkill(yuan: Yuan, name: string, line: string) {
  mkdirSync(join(yuan.data, 'skills', name), { recursive: true });
  writeFileSync(join(yuan.data, 'skills', name, 'SKILL.md'), skillText(name, line));
  recordSkillVersion(yuan.ledger, yuan.data, name, 'yuan', '学会');
}
function seedRevise(yuan: Yuan, name: string, oldLine: string, newLine: string) {
  seedSkill(yuan, name, oldLine);
  const version = propose(yuan.ledger, { artifact: `skill:${name}`, body: skillText(name, newLine), author: 'dream', reason: '用了几次发现要改' });
  learn(yuan.ledger, { kind: 'skill_revise', artifact: `skill:${name}`, version, line: `「${name}」有个改动想让你看`, action: 'approve' });
}
function seedArchive(yuan: Yuan, name: string, line: string) {
  seedSkill(yuan, name, line);
  learn(yuan.ledger, { kind: 'skill_archive', artifact: `skill:${name}`, line: `「${name}」很久没用了，要不要归档`, action: 'approve' });
}
const OLD = '先搜索，再汇总。';
const NEW = '先搜索，再核对来源，最后汇总。';
const skillsSection = (page: Page) => sectionOf(page, 'skills');
const proposal = (page: Page, name: string) => skillsSection(page).locator('li.skill-item[data-proposal]').filter({ hasText: name });
const liveItem = (page: Page, name: string) => skillsSection(page).getByRole('region', { name: '已启用', exact: true }).locator('li.skill-item[data-skill]').filter({ hasText: name });

test.describe('技能', () => {
  test('元学的技能用过一次：名字旁边写试用 1/3', async ({ page, yuan }) => {
    seedSkill(yuan, '短视频调研', OLD);
    recordSkillEvent(yuan.ledger, { name: '短视频调研', kind: 'used' });
    await yuan.open(page);
    await openSettings(page, 'skills');
    await expect(liveItem(page, '短视频调研').locator('small[data-trial]')).toHaveText('试用 1/3');
  });

  test('改动提议：待确认里有、任务面板等你里有；点开看对比；点改后正文是新的', async ({ page, yuan }) => {
    seedRevise(yuan, '资料整理', OLD, NEW);
    seedArchive(yuan, '旧清单', '逐条核对。');
    seedSkill(yuan, '短视频调研', OLD);
    recordSkillEvent(yuan.ledger, { name: '短视频调研', kind: 'used' });
    await yuan.open(page);

    await settle(page);
    const tasksToggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
    if (await tasksToggle.getAttribute('aria-pressed') !== 'true') await tasksToggle.click();
    const waiting = page.locator('#workspace section[aria-label=待处理]');
    await expect(waiting.locator('[data-row-skills]')).toContainText('技能提议');
    await expect(waiting.locator('[data-row-skills]')).toContainText('2 个');

    await openSettings(page, 'skills');
    await expect(proposal(page, '资料整理')).toBeVisible();
    await expect(proposal(page, '旧清单')).toBeVisible();
    await expect(proposal(page, '资料整理')).toHaveAttribute('data-kind', 'revise');
    await expect(proposal(page, '旧清单')).toHaveAttribute('data-kind', 'archive');
    await expect(liveItem(page, '短视频调研').locator('small[data-trial]')).toHaveText('试用 1/3');
    await expect(skillsSection(page).getByRole('region', { name: '待确认', exact: true }).locator('li[data-proposal]')).toHaveCount(2);
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(SHOTS, '3-设置技能-试用与提议.png') });

    await proposal(page, '资料整理').locator('button.skill-main').click();
    const diff = proposal(page, '资料整理').locator('.diff');
    await expect(diff.locator('.diff-line[data-kind=add]').filter({ hasText: NEW })).toHaveCount(1);
    await expect(diff.locator('.diff-line[data-kind=del]').filter({ hasText: OLD })).toHaveCount(1);
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(SHOTS, '4-改动提议的对比.png') });

    await proposal(page, '资料整理').getByRole('button', { name: '更新', exact: true }).click();
    await expect(proposal(page, '资料整理')).toHaveCount(0);
    await liveItem(page, '资料整理').locator('button.skill-main').click();
    await expect(liveItem(page, '资料整理').locator('.skill-doc')).toContainText(NEW);
    await page.reload();
    await openSettings(page, 'skills');
    await expect(proposal(page, '资料整理')).toHaveCount(0);
  });

  test('改动提议点不改：提议没了，正文没变', async ({ page, yuan }) => {
    seedRevise(yuan, '资料整理', OLD, NEW);
    await yuan.open(page);
    await openSettings(page, 'skills');
    await proposal(page, '资料整理').locator('button.skill-main').click();
    await proposal(page, '资料整理').getByRole('button', { name: '保持不变', exact: true }).click();
    await expect(proposal(page, '资料整理')).toHaveCount(0);
    await liveItem(page, '资料整理').locator('button.skill-main').click();
    const doc = liveItem(page, '资料整理').locator('.skill-doc');
    await expect(doc).toContainText(OLD);
    await expect(doc).not.toContainText(NEW);
    await page.reload();
    await openSettings(page, 'skills');
    await expect(proposal(page, '资料整理')).toHaveCount(0);
  });

  test('归档提议：点归档技能离开在用；点留着提议没了技能还在', async ({ page, yuan }) => {
    seedArchive(yuan, '旧清单', '逐条核对。');
    seedArchive(yuan, '老模板', '套用模板。');
    await yuan.open(page);
    await openSettings(page, 'skills');
    await expect(liveItem(page, '旧清单')).toHaveCount(1);
    await expect(liveItem(page, '老模板')).toHaveCount(1);

    await proposal(page, '旧清单').getByRole('button', { name: '归档', exact: true }).click();
    await expect(proposal(page, '旧清单')).toHaveCount(0);
    await expect(liveItem(page, '旧清单')).toHaveCount(0);

    await proposal(page, '老模板').getByRole('button', { name: '保留', exact: true }).click();
    await expect(proposal(page, '老模板')).toHaveCount(0);
    await expect(liveItem(page, '老模板')).toHaveCount(1);
    await page.reload();
    await openSettings(page, 'skills');
    await expect(liveItem(page, '旧清单')).toHaveCount(0);
    await expect(liveItem(page, '老模板')).toHaveCount(1);
    await expect(proposal(page, '老模板')).toHaveCount(0);
  });
});
