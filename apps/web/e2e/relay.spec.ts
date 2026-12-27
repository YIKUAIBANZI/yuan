// 专岗接力：主对话里一行进度原地走，点开是群；真 core + 假模型。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect, createGate } from './fixture.ts';
import type { Yuan } from './fixture.ts';

type Step = Parameters<Yuan['llm']['plan']['push']>[0];
const call = (name: string, args: Record<string, unknown>): Step => ({ text: '', toolCalls: [{ name, arguments: args, id: `c-${Math.random().toString(36).slice(2)}` }] });
const hand = (summary: string, checks: string[], outputs: object[] = []) => call('hand_back', { summary, outputs, decisions: [], open: [], checks: checks.map((_, n) => ({ n: n + 1, met: 'yes', how: '看过' })) });
const line = (page: Page) => page.getByRole('log', { name: '对话' }).locator('.relay-line');
const SHOTS = process.env.RELAY_SHOTS;
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  for (const scheme of ['light', 'dark'] as const) { await page.emulateMedia({ colorScheme: scheme }); await page.waitForTimeout(400); await page.screenshot({ path: join(SHOTS, `${name}-${scheme}.png`) }); }
  await page.emulateMedia({ colorScheme: 'light' });
}

test('接力：一行进度原地走到底，点开的群里有交接、提问和文件', async ({ page, yuan }) => {
  const queues = new Map<string, Step[]>([['元', []], ['调研', []], ['写作', []], ['核价', []]]);
  const push = (who: string, ...steps: Step[]) => queues.get(who)?.push(...steps);
  const orig = yuan.llm.plan.shift.bind(yuan.llm.plan);
  yuan.llm.plan.shift = () => {
    const body = yuan.llm.requests.at(-1)?.body ?? '';
    if (body.includes('"assign_bot"')) return queues.get('元')?.shift() ?? {};
    for (const [who, q] of queues) if (body.includes(`你现在是「${who}」`)) return q.shift() ?? {};
    return orig();
  };
  await yuan.open(page);
  await page.evaluate(async () => {
    for (const name of ['调研', '写作', '核价']) {
      const made = await fetch('/api/bots', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, role: `${name}的岗位。` }) });
      if (!made.ok) throw new Error(await made.text());
    }
  });
  const draft = join(yuan.data, 'workspace', '录屏工具推荐.md');
  mkdirSync(join(yuan.data, 'workspace'), { recursive: true }); writeFileSync(draft, '# 录屏工具推荐\n');
  const asking = createGate(); const pricing = createGate();
  const answer = createGate();
  push('元', call('plan', { title: '录屏工具推荐', steps: [
    { key: 'research', title: '查三款录屏工具', expect: '对比要点', bot: '调研', checks: ['三款都查到'] },
    { key: 'draft', title: '写推荐稿', expect: '一份稿子', bot: '写作', checks: ['有开头结尾'], after: ['research'] },
    { key: 'price', title: '核价格', expect: '核过的稿子', bot: '核价', checks: ['价格对过官网'], after: ['draft'] },
  ] }), { text: '调研先查，写作接着写，核价最后对一遍。' });
  push('调研', hand('OBS 免费；Loom 每月 15 刀；Screen Studio 每月 29 刀。', ['a']), { text: '查完了' });
  push('写作', { ...call('ask_peer', { to: '调研', question: 'Loom 的 15 刀是月付还是年付？' }) }, { text: '在等调研', pauseAfterChars: 1, gate: asking });
  push('调研', { text: '月付，年付是 12.5 刀。', pauseAfterChars: 1, gate: answer });
  push('写作', hand('稿子写好了，先讲免费的 OBS。', ['a'], [{ path: draft, what: '初稿' }]), { text: '写完了' });
  push('核价', hand('三个价格都和官网一致。', ['a'], [{ path: draft, what: '定稿' }]), { text: '核完了', pauseAfterChars: 1, gate: pricing });

  await page.locator('form.composer textarea').fill('调研三款录屏工具，写推荐稿，再核价格');
  await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
  await expect(line(page)).toContainText('正在写推荐稿');
  await expect(line(page)).toContainText('1/3');
  await shot(page, '1-一行进度');
  asking.release();
  await expect(line(page)).toContainText('在问调研');
  await line(page).getByRole('button').click();
  const group = page.locator('.relay-log');
  await expect(group).toContainText('Loom 的 15 刀是月付还是年付？');
  await shot(page, '2-在问上一步');
  answer.release();
  await expect(group).toContainText('月付，年付是 12.5 刀。');
  await expect(group.getByRole('button', { name: '录屏工具推荐.md' })).toBeVisible();
  await expect(line(page)).toContainText('2/3');
  await shot(page, '3-核价在做');
  await expect(line(page)).toHaveCount(1);
  const id = await line(page).getByRole('button').getAttribute('data-relay');
  queues.set('元', [call('judge_step', { plan_id: id, key: 'price', verdict: 'pass' }), { text: '稿子好了，三个价格都核过。' }]);
  pricing.release();
  await expect(line(page)).toContainText('3/3');
  await expect(page.getByRole('log', { name: '对话' })).toContainText('三个价格都核过');
  await shot(page, '4-做完');
  await group.getByRole('button', { name: '录屏工具推荐.md' }).first().click();
  await expect(page.locator('#workspace')).toContainText('录屏工具推荐');
});
