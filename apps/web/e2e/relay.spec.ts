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

/** 三个专岗各按自己的剧本回话，建好专岗、打开看板。 */
async function crew(page: Page, yuan: Yuan) {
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
  return { queues, push };
}
const threeSteps = call('plan', { title: '录屏工具推荐', steps: [
  { key: 'research', title: '查三款录屏工具', expect: '对比要点', bot: '调研', checks: ['三款都查到'] },
  { key: 'draft', title: '写推荐稿', expect: '一份稿子', bot: '写作', checks: ['有开头结尾'], after: ['research'] },
  { key: 'price', title: '核价格', expect: '核过的稿子', bot: '核价', checks: ['价格对过官网'], after: ['draft'] },
] });
const start = async (page: Page) => {
  await page.locator('form.composer textarea').fill('调研三款录屏工具，写推荐稿，再核价格');
  await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
};

test('接力：一行进度原地走到底，点开的群里有交接、提问和文件', async ({ page, yuan }) => {
  const { queues, push } = await crew(page, yuan);
  const draft = join(yuan.data, 'workspace', '录屏工具推荐.md');
  mkdirSync(join(yuan.data, 'workspace'), { recursive: true }); writeFileSync(draft, '# 录屏工具推荐\n');
  const asking = createGate(); const pricing = createGate();
  const answer = createGate();
  push('元', threeSteps, { text: '调研先查，写作接着写，核价最后对一遍。' });
  push('调研', hand('OBS 免费；Loom 每月 15 刀；Screen Studio 每月 29 刀。', ['a']), { text: '查完了' });
  push('写作', { ...call('ask_peer', { to: '调研', question: 'Loom 的 15 刀是月付还是年付？' }) }, { text: '在等调研', pauseAfterChars: 1, gate: asking });
  push('调研', { text: '月付，年付是 12.5 刀。', pauseAfterChars: 1, gate: answer });
  push('写作', hand('稿子写好了，先讲免费的 OBS。', ['a'], [{ path: draft, what: '初稿' }]), { text: '写完了' });
  push('核价', hand('三个价格都和官网一致。', ['a'], [{ path: draft, what: '定稿' }]), { text: '核完了', pauseAfterChars: 1, gate: pricing });

  await start(page);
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

test('接力群里往上翻一小格，来了新的不拽回底；回到最底又跟着走', async ({ page, yuan }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  const { push } = await crew(page, yuan);
  const asking = createGate(); const answer = createGate(); const again = createGate();
  push('元', threeSteps, { text: '调研先查。' });
  push('调研', hand(Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 款的要点。`).join('\n\n'), ['a']), { text: '查完了' });
  push('写作', call('ask_peer', { to: '调研', question: 'Loom 的 15 刀是月付还是年付？' }), { text: '在等调研', pauseAfterChars: 1, gate: asking });
  push('调研', { text: '月付，年付是 12.5 刀。', pauseAfterChars: 1, gate: answer });
  push('写作', hand('稿子写好了。', ['a']), { text: '写完了' });
  push('核价', call('ask_peer', { to: '写作', question: '价格按哪天的算？' }), { text: '在等写作' });
  push('写作', { text: '按今天官网的算。', pauseAfterChars: 1, gate: again });
  await start(page);
  await line(page).getByRole('button').click();
  const group = page.locator('.relay-log');
  const body = page.locator('.thread-body').filter({ has: group });
  const fromBottom = () => body.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect(group).toContainText('正在写推荐稿');
  await expect.poll(fromBottom).toBeLessThan(2);
  await body.hover();
  await page.mouse.wheel(0, -30);
  await expect.poll(fromBottom).toBeGreaterThan(10);
  const top = await body.evaluate(el => el.scrollTop);
  asking.release(); answer.release();
  await expect(group).toContainText('价格按哪天的算？');
  expect(Math.abs(await body.evaluate(el => el.scrollTop) - top)).toBeLessThanOrEqual(1);
  await page.mouse.wheel(0, 2000);
  await expect.poll(fromBottom).toBeLessThan(2);
  again.release();
  await expect(group).toContainText('按今天官网的算。');
  await expect.poll(fromBottom).toBeLessThan(2);
});
