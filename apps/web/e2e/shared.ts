import { expect, type Locator, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { present } from '../../core/test/helpers.ts';
import type { Yuan } from './fixture.ts';

/** 日夜两张截图；等主题过渡（.4s）走完再拍。 */
export async function shotTo(dir: string, page: Page, name: string) {
  mkdirSync(dir, { recursive: true });
  for (const [scheme, tag] of [['light', '日'], ['dark', '夜']] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(dir, `${name}-${tag}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}
/** 种一个做完等收下的没仓库任务：工人干活的目录里放文件，也登记成它交的产出。返回任务 id。 */
export function seedDoneTask(yuan: Yuan, title: string, files: readonly (readonly [id: string, name: string, body: string])[], deliverables?: readonly string[]) {
  const dir = join(yuan.data, 'workspace', title); mkdirSync(dir, { recursive: true });
  const ticket = yuan.tickets.dispatch(`seed:${title}`, { title, goal: 'g', taskDir: dir, worker: 'claude-code', threadId: 'thr-main', nodeId: 'test' });
  const now = new Date().toISOString();
  const assignment = present(yuan.tickets.latest(ticket.id));
  // 文件夹钮读的是工人会话的工作目录。
  yuan.ledger.db.prepare("INSERT INTO sessions(id,worker,node_id,cwd,created_at) VALUES(?,'claude-code','test',?,?)").run(`ses-seed-${ticket.id}`, dir, now);
  yuan.ledger.db.prepare("UPDATE assignments SET status='completed',ended_at=?,session_id=? WHERE id=?").run(now, `ses-seed-${ticket.id}`, assignment.id);
  yuan.ledger.db.prepare("UPDATE effects SET status='done' WHERE json_extract(payload,'$.ticketId')=?").run(ticket.id);
  yuan.tickets.setState(ticket.id, 'ended', 'done');
  for (const [id, name, body] of files) {
    const path = join(dir, name); writeFileSync(path, body);
    yuan.ledger.db.prepare('INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES (?,NULL,?,?,?,?,?)').run(id, ticket.id, path, name, Buffer.byteLength(body), now);
  }
  // 网页这类不是文档，工人要标了才算关键交付物。
  if (deliverables) yuan.ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,ticket_id,body,processed,created_at) VALUES (?,'worker','thr-main',?,?,1,?)").run(`seed-done-${ticket.id}`, ticket.id, JSON.stringify({ outcome: 'done', task_dir: dir, deliverables }), now);
  return ticket.id;
}
/** 在任务栏「全部」里找到这个已结束的任务（按天分组、已完成默认收着，逐个展开）并点开详情；文档卡和文件夹钮都在详情里。 */
export async function openTaskDetail(page: Page, id: string) {
  await page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && (a.effect as KeyframeEffect | null)?.pseudoElement?.startsWith('::view-transition')));
  const toggle = page.locator('.chat-head button.head-toggle[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  const tab = page.locator('#workspace .ws-tabs').getByRole('button', { name: '全部', exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-pressed', 'true');
  const row = page.locator(`#workspace [data-row-task="${id}"]`);
  const fold = page.locator('#workspace section[data-group=ended] > h3 button[aria-expanded]');
  if (await fold.count() && await fold.getAttribute('aria-expanded') !== 'true') await fold.click();
  if (!await row.isVisible()) for (const closed of await page.locator('#workspace [data-fold="settled"][aria-expanded="false"]').all()) await closed.click();
  await row.click();
  await expect(page.locator('aside#workspace .thread-title')).toBeVisible();
}
/** 资料页切到「配置」：默认停在「活动」，那些卡在另一格。 */
export async function openConfig(page: Page) {
  const tab = page.locator('#workspace .ws-tabs').getByRole('button', { name: '配置', exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-pressed', 'true');
}
export const visibleText = (page: Page) => page.evaluate(() => document.body.innerText);
// 界面上不许出现票号和英文状态词（第 6 项指标）。
export const TICKET = /\b(tkt|asg|ses|apr|inb|thr)[-_][0-9A-Za-z]/;
export const STATUS_EN = /\b(running|queued|starting|stop_requested|stopped|ended|done|failed|cancelled|accepted|pending|waiting_user|unknown|phase|all_done|muted)\b/i;

export const SECTION_LABELS = { general: '通用', models: '模型', usage: '用量', connectors: '连接器', desktop: '浏览器与电脑', skills: '技能', access: '权限', channels: '渠道', archive: '归档' } as const;
export type SettingsSection = keyof typeof SECTION_LABELS;
/** 设置大卡里这一分区的内容区。 */
export const sectionOf = (page: Page, id: SettingsSection) => page.locator(`#settings section.settings-main[data-section=${id}]`);

/** 打开设置大卡并切到这一分区；已经开着就只切。推进来的页退回根上。 */
export async function openSettings(page: Page, id: SettingsSection) {
  const dialog = page.locator('#settings');
  // 设置那张卡头一次打开才挂上，所以看得见看不见，不去读它的 open。
  if (!await dialog.isVisible()) await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.locator('.settings-tab', { hasText: new RegExp(`^${SECTION_LABELS[id]}$`) }).click();
  await expect(sectionOf(page, id)).toBeVisible();
  const pushed = dialog.locator('.settings-pushed');
  while (await pushed.count()) await pushed.locator('.set-back').first().click();
}
/** 从推进来的页退一层：按钮上写着上一页的名字。 */
export const back = (page: Page, to: string) => page.locator('#settings .settings-pushed').getByRole('button', { name: `返回${to}`, exact: true });
export async function closeSettings(page: Page) {
  const dialog = page.locator('#settings');
  if (await dialog.isVisible()) await dialog.getByRole('button', { name: '关闭', exact: true }).first().click();
  await expect(dialog).toBeHidden();
}

/** 设置 → 模型「提供方」里每一家的名字，按先后次序。 */
export const brainNames = (page: Page) => page.locator('#settings section[aria-label="提供方"] .brain-name');
/** 打开设置 → 模型，等次序出来。 */
export async function openModels(page: Page) {
  await openSettings(page, 'models');
  await expect(brainNames(page).first()).toBeVisible();
}
/** 模型页「分工」里的一行：大脑、意图、整理记忆、系统回复。 */
export const duty = (page: Page, name: '大脑' | '意图' | '整理记忆' | '系统回复') => page.locator(`#settings section[aria-label="分工"] .brain-row[data-duty="${name}"]`);
/** 推进来的「大脑」页。 */
export const orderPage = (page: Page) => page.locator('#settings [data-model-page=brain-order]');
/** 大脑页里的先后次序那组单选；下面还有「其他提供方」和排第一那家的「模型」一组。 */
export const orderRadios = (page: Page) => orderPage(page).getByRole('radiogroup', { name: '先后次序' });
/** 当大脑的几家，按先后。 */
export const orderNames = (page: Page) => orderRadios(page).locator('.brain-name');
/** 大脑页「其他提供方」：连着、没停用、不当大脑的几家。 */
export const otherNames = (page: Page) => orderPage(page).getByRole('list', { name: '其他提供方' }).locator('.brain-name');
/** 从模型页点「分工 → 大脑」进先后次序那页。 */
export async function openOrder(page: Page) {
  await openModels(page);
  await duty(page, '大脑').getByRole('button').click();
  await expect(orderPage(page).locator('.brain-name').first()).toBeVisible();
  // 推页走视图过渡，过渡没完时指针落在过渡层上，拖不动。
  await page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && (a.effect as KeyframeEffect | null)?.pseudoElement?.startsWith('::view-transition')));
}
/** 从推进来的页退回模型页。 */
export async function backToModels(page: Page) {
  await back(page, '模型').click();
  await expect(brainNames(page).first()).toBeVisible();
}
/** 进大脑页把那一家设成大脑（不在大脑里就先加上，再挪到第一），再退回模型页。设置卡留着开。 */
export async function toFront(page: Page, label: string) {
  await openOrder(page);
  const add = orderPage(page).getByRole('button', { name: `添加 ${label}`, exact: true });
  if (await add.count()) await add.click();
  await orderRadios(page).getByRole('radio', { name: label, exact: true }).click();
  await expect(orderRadios(page).getByRole('radio', { checked: true })).toHaveAccessibleName(label);
  await backToModels(page);
}

/** 推进来的「添加提供方」页。 */
export const addPage = (page: Page) => page.locator('#settings [data-model-page=add]');
/** 从模型页点提供方底下的「添加提供方」进添加页。 */
export async function openAdd(page: Page) {
  await page.locator('#settings [data-page=model-add]').click();
  await expect(addPage(page)).toBeVisible();
}
/** 添加页里点本机扫到的那一家，点一下就连；连成了落到它自己的页。 */
export async function connectFound(page: Page, id: string, label: string) {
  await addPage(page).getByRole('button', { name: `连接 ${label}`, exact: true }).click();
  await expect(page.locator(`#settings [data-brain-page=${id}]`)).toBeVisible();
}

/** 推进来的页底下那颗：点了原地再问一次。自己加进来的那几家叫「移除」，别的叫「断开」。 */
export async function dropHere(scope: Locator, act: '断开' | '移除' = '断开') {
  await scope.getByRole('button', { name: act === '断开' ? '断开连接' : '移除', exact: true }).click();
  await scope.getByRole('group', { name: `确认${act}` }).getByRole('button', { name: act, exact: true }).click();
}
