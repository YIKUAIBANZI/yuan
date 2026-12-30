// 初识（TECH B31）：真 core + 假 HOME 里自己造的 Claude Code 会话，走「开始 → 在读 → 交卷 → 认」。
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { openConfig } from './shared.ts';

// 假工人遇到这句话就等门文件出现才交卷：测试趁这段空当把 result.json 写进任务目录。
const GATE = join(tmpdir(), `yuan-intro-gate-${randomUUID()}`);
test.use({ workerScene: `hold:${GATE}:认识这台电脑的主人`, brainScene: { claude: 'normal', codex: 'normal' } });

const TITLE = '初识：读你在这台电脑上的对话';
const settle = (page: Page) => page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running' && (a.effect as KeyframeEffect | null)?.pseudoElement?.startsWith('::view-transition')));
const group = (page: Page) => page.locator('#workspace section.ws-group.intro[aria-label=导入信息]');

/** 资料 → 记忆 → 读来的。 */
async function openIntro(page: Page) {
  await settle(page);
  if (await group(page).isVisible()) return;
  const toggle = page.locator('button.who-main');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await settle(page);
  await openConfig(page);
  await page.locator('#workspace [data-page=memory]').click();
  await page.locator('#workspace [data-page=intro]').click({ timeout: 15000 });
  await expect(group(page)).toBeVisible({ timeout: 15000 });
}

/** 假 HOME 里放一份 Claude Code 会话：三句他打的字，中间夹 AI 的回话。 */
function seedSession(yuan: Yuan) {
  const home = dirname(yuan.data);
  const cwd = '/Users/fake/projects/demo';
  const dir = join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const user = (text: string, m: number) => ({ type: 'user', timestamp: at(m), cwd, message: { role: 'user', content: text } });
  const ai = (id: string, text: string, m: number) => ({ type: 'assistant', timestamp: at(m), message: { id, role: 'assistant', content: [{ type: 'text', text }] } });
  const rows = [
    { type: 'ai-title', aiTitle: '做个小工具' },
    user('我在读研，方向是人机交互，做的是桌面端的 AI 助手', 30),
    ai('a1', '好的，我先看一下目录结构。', 29),
    user('以后回复都用中文，先给结论再说理由', 20),
    ai('a2', '收到。', 19),
    user('这个项目放在 demo 目录下，现在做到登录页', 10),
  ];
  writeFileSync(join(dir, 's1.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

/** 让 claude 排第一：初识派的工人跟着前台第一家大脑走，夹具里只有 claude 对得上假工人。 */
function claudeFirst(yuan: Yuan) {
  yuan.ledger.db.prepare('UPDATE brain_order SET position = position + 1').run();
  yuan.ledger.db.prepare("UPDATE brain_order SET position = 0 WHERE brain = 'claude'").run();
  // 当大脑的是主人挑的那串（brain.chain），不跟次序走：去掉存下的那串，下次按新次序重记。
  yuan.ledger.db.prepare("DELETE FROM settings WHERE key = 'brain.chain'").run();
}

const taskDirOf = (yuan: Yuan) => {
  const row = yuan.ledger.db.prepare('SELECT t.mandate FROM intro_runs r JOIN tickets t ON t.id = r.ticket_id ORDER BY r.rowid DESC LIMIT 1').get() as { mandate: string } | undefined;
  return row ? (JSON.parse(row.mandate) as { task_dir: string }).task_dir : '';
};

test('资料→记忆：导入信息列出 Claude Code 和没连的邮箱，点连接去连接器页', async ({ page, yuan }) => {
  seedSession(yuan);
  await yuan.open(page);
  await openIntro(page);
  const intro = group(page);
  await expect(intro).toBeVisible();
  const claude = intro.locator('[data-intro-source=claude]');
  await expect(claude).toContainText('Claude Code');
  await expect(claude).toContainText('1 段对话');
  const mail = intro.locator('[data-intro-source=mail]');
  await expect(mail.getByRole('button', { name: '连接', exact: true })).toBeVisible();
  await expect(intro.locator('button.intro-start')).toBeVisible();
  // 没连的那路不带开关，不算进「开始」的来源。
  await expect(mail.getByRole('switch')).toHaveCount(0);

  await mail.getByRole('button', { name: '连接', exact: true }).click();
  const dialog = page.locator('#settings');
  await expect(dialog).toBeVisible();
  // 邮箱和另外三家是一次连上的，落在 Google 那一页。
  await expect(dialog.locator('section[data-connector-page=google]')).toBeVisible();
  await expect(dialog.locator('[data-connector-page]')).toHaveCount(1);
});

test('开始 → 在读 → 点进任务 → 交卷 → 条目分类 → 改、认、划，刷新后不回来', async ({ page, yuan }) => {
  test.setTimeout(120_000);
  seedSession(yuan);
  claudeFirst(yuan);
  await yuan.open(page);
  await openIntro(page);
  const intro = group(page);
  await intro.locator('button.intro-start').click();

  const running = intro.locator('[data-intro-run]');
  await expect(running).toContainText('读取中', { timeout: 15000 });
  await expect(intro.locator('button.intro-start')).toHaveCount(0);

  // 点「在读」跳到右边那张任务票。
  await running.click();
  await expect(page.locator(`section[aria-label="任务详情：${TITLE}"]`)).toBeVisible({ timeout: 15000 });

  // 工人的活：把 result.json 写进这张票的任务目录，再放门。
  await expect.poll(() => taskDirOf(yuan)).not.toBe('');
  const taskDir = taskDirOf(yuan);
  expect(existsSync(join(taskDir, '.materials', '01.md'))).toBe(true);
  expect(readFileSync(join(taskDir, '.materials', '01.md'), 'utf8')).toContain('人机交互');
  writeFileSync(join(taskDir, 'result.json'), JSON.stringify({
    items: [
      { kind: 'who', text: '在读研，方向是人机交互', refs: [{ id: 'c1', quote: '我在读研，方向是人机交互' }] },
      { kind: 'how', text: '回复用中文，结论先行', refs: ['c2'] },
      { kind: 'doing', text: '桌面端 AI 助手项目，在 demo 目录，做到登录页', refs: ['c3'] },
      { kind: 'who', text: '编号对不上的会被丢掉', refs: ['c99'] },
    ],
  }));
  writeFileSync(GATE, 'go');

  // 交卷后「在读」没了，条目按 who / doing / how 分组；对不上编号的那条不在。
  await expect.poll(() => (yuan.ledger.db.prepare('SELECT status FROM intro_runs ORDER BY rowid DESC LIMIT 1').get() as { status: string }).status, { timeout: 30000 }).toBe('done');
  await page.reload();
  await openIntro(page);
  await expect(running).toHaveCount(0);
  await expect(intro.locator('li[data-intro-item]')).toHaveCount(3);
  const kinds = intro.locator('div.intro-kind[role=group]');
  await expect(kinds).toHaveCount(3);
  const who = intro.locator('div.intro-kind[role=group]').filter({ hasText: '在读研，方向是人机交互' });
  await expect(who.locator('li[data-intro-item]')).toHaveCount(1);
  await expect(intro).not.toContainText('编号对不上');

  // 主对话里元开了口（假 claude 的回话）。
  await expect(page.getByText('收到。').first()).toBeVisible({ timeout: 30000 });

  // 点出处展开原话、目录、日期。
  const row = intro.locator('li[data-intro-item]').filter({ hasText: '在读研' });
  await row.locator('button.intro-ref').click();
  await expect(row.locator('button.intro-ref')).toHaveAttribute('aria-expanded', 'true');
  await expect(row.locator('.mem-quote')).toContainText('我在读研，方向是人机交互');
  await expect(row.locator('.intro-where')).toContainText('/Users/fake/projects/demo');

  // 改字：Esc 还原、清空不发请求、Enter 存下。
  const puts: string[] = [];
  page.on('request', r => { if (r.method() === 'PUT' && r.url().includes('/api/intro/items/')) puts.push(r.url()); });
  const edit = row.getByRole('textbox', { name: '在读研，方向是人机交互', exact: true });
  await edit.click(); await edit.fill('改到一半'); await page.keyboard.press('Escape');
  await expect(edit).toHaveValue('在读研，方向是人机交互');
  await edit.click(); await edit.fill(''); await page.keyboard.press('Enter');
  await expect(edit).toHaveValue('在读研，方向是人机交互');
  expect(puts).toHaveLength(0);
  await edit.click(); await edit.fill('在读研，方向是人机交互和 AI 助手'); await page.keyboard.press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  // 改过的字等于认了改后的版本：进档案，不再留在待认里。
  await expect.poll(() => readFileSync(join(yuan.data, 'memory/profile.md'), 'utf8')).toContain('在读研，方向是人机交互和 AI 助手');

  // 认「回复用中文」：行马上没，刷新后也不回来，偏好里多了这一句。
  const how = intro.locator('li[data-intro-item]').filter({ hasText: '回复用中文' });
  const id = await how.getAttribute('data-intro-item');
  await how.hover();
  await how.getByRole('button', { name: '正确', exact: true }).click();
  await expect(intro.locator(`li[data-intro-item=${id}]`)).toHaveCount(0);
  await expect.poll(() => readFileSync(join(yuan.data, 'memory/preferences.md'), 'utf8')).toContain('回复用中文，结论先行');

  await page.reload();
  await openIntro(page);
  await expect(group(page).locator('li[data-intro-item]')).toHaveCount(1);
  await expect(group(page).locator(`li[data-intro-item=${id}]`)).toHaveCount(0);

  // 不对：划掉的也不回来。
  const doing = group(page).locator('li[data-intro-item]').filter({ hasText: '桌面端 AI 助手项目' });
  await doing.hover();
  await doing.getByRole('button', { name: '有误', exact: true }).click();
  await expect(doing).toHaveCount(0);
  await page.reload();
  await openIntro(page);
  await expect(group(page).locator('li[data-intro-item]')).toHaveCount(0);
});
