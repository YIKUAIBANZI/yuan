// 输入框：元的主对话里是一行（加号、字、右边一个钮），多行时按钮贴底，挂了文件卡在这一行上面。
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';

const form = (page: Page) => page.locator('form.composer');
const line = (page: Page) => form(page).locator('.composer-line');
const box = (page: Page) => form(page).getByRole('combobox', { name: '写给元的消息', exact: true });
const add = (page: Page) => line(page).getByRole('button', { name: '添加文件', exact: true });
const send = (page: Page) => line(page).getByRole('button', { name: '发送', exact: true });
const mic = (page: Page) => line(page).getByRole('button', { name: '语音输入', exact: true });

const bounds = async (loc: ReturnType<Page['locator']>) => {
  const b = await loc.boundingBox();
  if (!b) throw new Error('没有框');
  return { top: b.y, bottom: b.y + b.height, mid: b.y + b.height / 2 };
};

test.use({ viewport: { width: 1280, height: 800 } });

test('元的输入框是一行：加号、字、右边一个钮；没有模型胶囊；空着是语音，打了字多一个发送', async ({ page, yuan }) => {
  await yuan.open(page);
  await expect(line(page)).toBeVisible();
  await expect(form(page).locator('.capsule')).toHaveCount(0);
  await expect(form(page).locator('.composer-top, .composer-bottom, .composer-gap')).toHaveCount(0);
  await expect(line(page).getByRole('button')).toHaveCount(2);
  const [a, b, m] = [await add(page).boundingBox(), await box(page).boundingBox(), await mic(page).boundingBox()];
  if (!a || !b || !m) throw new Error('没有框');
  expect(a.x + a.width).toBeLessThanOrEqual(b.x + 1);
  expect(b.x + b.width).toBeLessThanOrEqual(m.x + 1);
  await expect(send(page)).toHaveCount(0);

  await box(page).fill('在吗');
  await expect(send(page)).toBeVisible();
  // 有草稿也留着话筒，接着口述（q623）。
  await expect(mic(page)).toBeVisible();
  await expect(line(page).getByRole('button')).toHaveCount(3);
  await box(page).fill('');
  await expect(mic(page)).toBeVisible();
});

test('一行字时加号、字、发送竖直居中；三行字时加号和发送贴着字框的下沿', async ({ page, yuan }) => {
  await yuan.open(page);
  await box(page).fill('在吗');
  await expect(send(page)).toBeVisible();
  const one = { add: await bounds(add(page)), box: await bounds(box(page)), send: await bounds(send(page)) };
  expect(Math.abs(one.add.mid - one.box.mid)).toBeLessThanOrEqual(2);
  expect(Math.abs(one.send.mid - one.box.mid)).toBeLessThanOrEqual(2);

  await box(page).fill('第一行\n第二行\n第三行');
  await expect.poll(async () => (await bounds(box(page))).bottom - (await bounds(box(page))).top).toBeGreaterThan(one.box.bottom - one.box.top + 20);
  // 换字时发送钮重新弹出来（pop-in 从 0.6 倍放大），等它落定再量。
  const gap = async (loc: ReturnType<Page['locator']>) => Math.abs((await bounds(loc)).bottom - (await bounds(box(page))).bottom);
  await expect.poll(() => gap(add(page))).toBeLessThanOrEqual(2);
  await expect.poll(() => gap(send(page))).toBeLessThanOrEqual(2);
});

test('挂了文件：文件卡在这一行上面、同一个框里；发出去后卡消失', async ({ page, yuan }) => {
  await yuan.open(page);
  await page.locator('input[type=file]').setInputFiles({ name: '备忘.txt', mimeType: 'text/plain', buffer: Buffer.from('蓝鲸') });
  const chips = form(page).locator('.composer-row').getByLabel('要发的文件', { exact: true });
  await expect(chips.getByText('备忘.txt')).toBeVisible();
  const row = await form(page).locator('.composer-row').boundingBox();
  const chipBox = await chips.boundingBox();
  const lineBox = await line(page).boundingBox();
  if (!row || !chipBox || !lineBox) throw new Error('没有框');
  expect(chipBox.y + chipBox.height).toBeLessThanOrEqual(lineBox.y + 1);
  expect(chipBox.y).toBeGreaterThanOrEqual(row.y - 1);
  expect(lineBox.y + lineBox.height).toBeLessThanOrEqual(row.y + row.height + 1);
  await box(page).fill('看看这个');

  yuan.llm.plan.push({ text: '看到了' });
  await send(page).click();
  await expect(chips).toHaveCount(0);
});

// Mac 壳的语音桥接换成页面里的替身：命令记下来，事件由用例按原生的顺序发。
const fakeSpeech = (page: Page) => page.addInitScript(() => {
  const w = window as unknown as { __speech: { op: string; sessionId: string }[]; webkit: unknown };
  w.__speech = [];
  w.webkit = { messageHandlers: { yuanSpeech: { postMessage: async (command: { op: string; sessionId: string }) => { w.__speech.push(command); } } } };
});
const speechOps = (page: Page) => page.evaluate(() => (window as unknown as { __speech: { op: string }[] }).__speech.map(c => c.op));
const speak = (page: Page, event: Record<string, unknown>) => page.evaluate(detail => {
  const sessionId = (window as unknown as { __speech: { sessionId: string }[] }).__speech[0]?.sessionId;
  window.dispatchEvent(new CustomEvent('yuan:speech', { detail: { sessionId, ...detail } }));
}, event);
const stopMic = (page: Page) => line(page).getByRole('button', { name: '停止语音输入', exact: true });

test('听写：点话筒焦点留在框里；停止钮外圈跟着音量涨落', async ({ page, yuan }) => {
  await fakeSpeech(page);
  await yuan.open(page);
  await box(page).focus();
  await mic(page).click();
  await expect(box(page)).toBeFocused();
  await speak(page, { type: 'ready' });
  await expect(stopMic(page)).toBeVisible();
  await speak(page, { type: 'level', value: 0.8 });
  await expect.poll(() => stopMic(page).evaluate(el => getComputedStyle(el).getPropertyValue('--speech-level').trim())).toBe('0.8');
  await expect.poll(() => stopMic(page).evaluate(el => getComputedStyle(el).boxShadow)).not.toBe('none');
  await speak(page, { type: 'input_end', reason: 'stopped' });
  await expect.poll(() => line(page).getByRole('button', { name: '停止语音输入', exact: true }).evaluate(el => el.style.getPropertyValue('--speech-level'))).toBe('');
});

test('听写中按回车：先停，字落进草稿后发出去', async ({ page, yuan }) => {
  await fakeSpeech(page);
  await yuan.open(page);
  await box(page).focus();
  await mic(page).click();
  await speak(page, { type: 'ready' });
  await speak(page, { type: 'partial', text: '帮我看一下' });
  await expect(stopMic(page)).toBeVisible();
  await box(page).press('Enter');
  expect(await speechOps(page)).toEqual(['start', 'finish']);
  await speak(page, { type: 'final', text: '帮我看一下今天的任务。' });
  await speak(page, { type: 'end', reason: 'stopped' });
  await expect(page.locator('.msg-text').getByText('帮我看一下今天的任务。', { exact: true })).toBeVisible();
  await expect(box(page)).toHaveValue('');
});

test('听写中按 Esc：作废这次，原草稿不动、不发', async ({ page, yuan }) => {
  await fakeSpeech(page);
  await yuan.open(page);
  await box(page).fill('已经打的字');
  await mic(page).click();
  await speak(page, { type: 'ready' });
  await speak(page, { type: 'partial', text: '不要了' });
  await expect(stopMic(page)).toBeVisible();
  await box(page).press('Escape');
  expect(await speechOps(page)).toEqual(['start', 'cancel']);
  await speak(page, { type: 'final', text: '不要了。' });
  await expect(mic(page)).toBeVisible();
  await expect(box(page)).toHaveValue('已经打的字');
  await expect(page.locator('.msg-text').getByText('不要了', { exact: false })).toHaveCount(0);
});
