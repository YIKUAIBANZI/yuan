// 随机时序、随机本地存储下，输入框那一排和整页得守住的几条。
import type { Page } from '@playwright/test';
import { test, expect, createGate } from './fixture.ts';
import { forAll } from '../../core/test/prop/kit.ts';

const box = (page: Page) => page.getByRole('combobox', { name: /^写给.*的消息$/ });

test('不管 core 回得多慢、回复出得多快，从发出到说完按钮一直是同一个「停」', async ({ page, yuan }) => {
  await yuan.open(page);
  let delay = 0;
  await page.route('**/api/messages', async route => {
    if (route.request().method() === 'POST') await new Promise(r => setTimeout(r, delay));
    await route.continue();
  });
  let round = 0;
  await forAll((d) => ({ post: d.pick([0, 30, 250, 700]), hold: d.pick([0, 50, 400]), after: d.int(1, 3) }), async ({ post, hold, after }) => {
    delay = post; const reply = `回复第${++round}条完`;
    const gate = createGate();
    yuan.llm.plan.push({ text: reply, pauseAfterChars: after, gate });
    await box(page).fill(`第${round}句`);
    await page.evaluate(() => {
      const w = window as unknown as { __seen: (string | null)[]; __watch?: MutationObserver };
      w.__watch?.disconnect();
      const node = document.querySelector('.composer .bar-go');
      const look = () => {
        const now = document.querySelector('.composer .bar-go');
        const label = now === null ? null : now === node ? now.getAttribute('aria-label') : '换了节点';
        if (w.__seen.at(-1) !== label) w.__seen.push(label);
      };
      w.__seen = []; look();
      w.__watch = new MutationObserver(look);
      w.__watch.observe(document.querySelector('.composer') as Element, { subtree: true, childList: true, attributes: true });
    });
    await page.locator('form.composer').getByRole('button', { name: '发送', exact: true }).click();
    await expect.poll(() => yuan.llm.plan.length).toBe(0);
    await new Promise(r => setTimeout(r, hold));
    gate.release();
    await expect(page.locator('.msg-yuan', { hasText: reply }).last()).toBeVisible();
    await expect(page.locator('.composer .bar-go')).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __seen: unknown }).__seen)).toEqual(['发送', '停', null]);
  }, { runs: 8 });
  expect(round).toBeGreaterThanOrEqual(8);
});

test('话筒和停止钮随便怎么点，焦点都留在输入框', async ({ page, yuan }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __speech: { sessionId: string }[]; webkit: unknown };
    w.__speech = [];
    w.webkit = { messageHandlers: { yuanSpeech: { postMessage: async (command: { sessionId: string }) => { w.__speech.push(command); } } } };
  });
  await yuan.open(page);
  const speak = (event: Record<string, unknown>) => page.evaluate(detail => {
    const sessionId = (window as unknown as { __speech: { sessionId: string }[] }).__speech.at(-1)?.sessionId;
    window.dispatchEvent(new CustomEvent('yuan:speech', { detail: { sessionId, ...detail } }));
  }, event);
  const line = page.locator('form.composer');
  await box(page).focus();
  let clicks = 0;
  await forAll((d) => d.list(() => ({ op: d.pick(['mic', 'type', 'clear'] as const), ready: d.bool() }), 3, 8), async (ops) => {
    for (const { op, ready } of ops) {
      if (op === 'type') await page.keyboard.type('字');
      else if (op === 'clear') await box(page).fill('');
      else {
        await line.getByRole('button', { name: '语音输入', exact: true }).click(); clicks++;
        await expect(box(page)).toBeFocused();
        if (ready) await speak({ type: 'ready' });
        const stop = line.getByRole('button', { name: /^(停止|取消)语音输入$/ });
        await expect(stop).toBeVisible();
        await stop.click(); clicks++;
        await expect(box(page)).toBeFocused();
        await speak({ type: 'end', reason: 'stopped' });
        await expect(stop).toHaveCount(0);
      }
      await expect(box(page)).toBeFocused();
    }
  }, { runs: 4 });
  expect(clicks).toBeGreaterThan(8);
});

const KEYS = ['color', 'route', 'conv', 'conv-folded', 'conv-folder', 'conv-seen', 'draft', 'draft-folders', 'draft-reply', 'drafts', 'notices', 'notify', 'outbox', 'profile-tab', 'reloaded', 'seen', 'settings', 'settings.found', 'show-steps', 'side', 'side-width', 'theme', 'workspace', 'ws-width'].map(k => `yuan.${k}`);
const route = (kind: string) => JSON.stringify({ panel: 'tasks', tab: 'today', stack: [{ kind, id: 'no-such', name: 'no-such' }] });
const JUNK = ['', 'not json', 'null', 'true', '-1', '1e308', '"x"', '[]', '{}', '[null]', '[{}]', '{"a":1}', '{"a":null}', '{"conv":"x","reply":{}}', '[{"localId":1}]', '[{"localId":"l","text":"t","state":"sending","files":7}]',
  '{"panel":"profile","tab":"all","stack":[]}', ...['task', 'file', 'plan', 'run', 'schedule', 'inbox', 'notebook', 'forget', 'bot-role', 'bot-look', 'text', 'pulse'].map(route)];

test('本地存储里塞什么垃圾、右栏画到一半抛错，对话和输入框都还能用', async ({ page, yuan }) => {
  await yuan.open(page);
  const crashes: string[] = [];
  page.on('console', m => { if (m.type() === 'error' && /TypeError/.test(m.text())) crashes.push(m.text()); });
  const usable = async () => {
    await expect(box(page)).toBeEditable({ timeout: 4000 });
    await box(page).fill('还能打字');
    await expect(box(page)).toHaveValue('还能打字');
    await expect(page.locator('.msg').first()).toBeVisible({ timeout: 4000 });
  };
  await forAll((d) => d.list(() => [d.pick(KEYS), d.pick(JUNK)] as const, 1, 12), async (entries) => {
    await page.evaluate(list => { localStorage.clear(); for (const [k, v] of list) localStorage.setItem(k as string, v as string); }, entries);
    await page.reload();
    await usable();
  }, { runs: 14 });

  // 右栏的文件页：core 回一份形状不对的东西，让这一页画的时候抛错。
  await page.route('**/api/files/**', r => r.fulfill({ json: { id: 'bad', name: { broken: true }, size: 1, exists: false, archived_at: null } }));
  await page.evaluate(v => { localStorage.clear(); localStorage.setItem('yuan.route', v); localStorage.setItem('yuan.workspace', 'true'); }, route('file'));
  await page.reload();
  await expect.poll(() => crashes.length).toBeGreaterThan(0);
  await usable();
});
