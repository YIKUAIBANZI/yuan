import type { Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { openTaskDetail, seedDoneTask } from './shared.ts';
import { quoteBody } from '../src/quote-body.ts';

const MD = `# 筛选标准

入选标准：论文原文或官方仓库可访问，发表时间在最近两年内。

来源分层：一手是 arXiv 和官方博客，二手是综述和媒体转述。
`;
const HTML = `<!doctype html><html lang="zh"><head><meta charset="utf-8"></head><body>
<h1>本周数字</h1><p id="pick">点这里看数。</p><p id="note">周四最多，因为把积压的评审一起收了。</p>
<button id="go">看数</button>
<script>document.getElementById('go').onclick=()=>{document.getElementById('pick').textContent='那天完成 9 件'}</script></body></html>`;

const rowOf = (page: Page, id: string) => page.locator(`aside#workspace button.doc-card[data-row-file=${id}]`);
const previewOf = (page: Page, name: string) => page.locator(`section.file-preview[aria-label="${name}"]`);
const sentBodies = (yuan: Yuan) => (yuan.ledger.db.prepare("SELECT body FROM inbound WHERE body LIKE '关于%' ORDER BY created_at").all() as { body: string }[]).map(r => r.body);

async function openSpace(page: Page, yuan: Yuan) {
  const id = seedDoneTask(yuan, '调研', [['out-md', '筛选标准.md', MD], ['out-web', '本周数字.html', HTML]], ['筛选标准.md', '本周数字.html']);
  await yuan.open(page);
  await openTaskDetail(page, id);
  await expect(rowOf(page, 'out-web')).toBeVisible();
}

test('Markdown：选两段、各写评论、底部写一句，发出去是一条带两段引用的消息', async ({ page, yuan }) => {
  await openSpace(page, yuan);
  await rowOf(page, 'out-md').click();
  const preview = previewOf(page, '筛选标准.md');
  const pill = preview.getByRole('button', { name: '加到对话' });
  const cards = preview.locator('li.quote-card');

  await preview.locator('.preview p', { hasText: '入选标准：' }).click({ clickCount: 3 });
  await pill.click();
  await expect(cards).toHaveCount(1);
  await expect(cards.first().getByLabel('评论')).toBeFocused();
  await page.keyboard.type('这条太严了');
  await page.keyboard.press('Enter');
  await expect(preview.getByLabel('对这份产出说一句')).toBeFocused();
  await expect(cards.first().getByLabel('评论')).toHaveValue('这条太严了');

  // 第二段是最后一段：从中间拖到底部输入栏里松手，选区的一头落在正文外面也要读到。
  const last = preview.locator('.preview p', { hasText: '来源分层：' });
  const lastText = (await last.textContent()) ?? '';
  const from = await last.boundingBox();
  const to = await preview.getByLabel('对这份产出说一句').boundingBox();
  if (!from || !to) throw new Error('没有找到要拖的位置');
  await page.mouse.move(from.x + 40, from.y + 10);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
  await page.mouse.up();
  await pill.click();
  await expect(cards).toHaveCount(2);
  const picked = (await cards.nth(1).locator('.quote-text').textContent()) ?? '';
  expect(picked.length).toBeGreaterThan(5);
  expect(lastText).toContain(picked);
  expect(picked).not.toMatch(/入选标准|这条太严了|评论/);
  await expect(cards.nth(1).getByLabel('评论')).toBeFocused();
  await page.keyboard.type('加例子');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('比如媒体报道');

  await preview.getByLabel('对这份产出说一句').fill('整体再短一点');
  yuan.llm.plan.push({ text: '好，都改。' });
  await expect(preview.locator('form.preview-form').getByRole('button', { name: '发送', exact: true })).toBeVisible();
  await cards.nth(1).getByLabel('评论').press('ControlOrMeta+Enter');

  const bubbles = page.locator('article.msg-banz').filter({ has: page.locator('.msg-quote') });
  await expect(bubbles).toHaveCount(1);
  await expect(bubbles.locator('.msg-quote')).toHaveCount(2);
  await expect(bubbles.locator('[data-message-text]')).not.toContainText('> ');
  await expect(bubbles.locator('[data-message-text]')).toContainText('整体再短一点');
  await expect(bubbles.locator('[data-message-text]')).not.toContainText('关于「');
  await expect(bubbles.locator('.msg-about')).toHaveText('筛选标准.md');
  await expect(cards).toHaveCount(0);

  const texts = await bubbles.locator('.msg-quote').allTextContents();
  const notes = '这条太严了|加例子\n比如媒体报道'.split('|');
  const expected = `关于「筛选标准.md」：${quoteBody(texts.map((text, i) => ({ text, note: notes[i] ?? '' })), '整体再短一点')}`;
  expect(texts[0]).toMatch(/^入选标准/);
  expect(texts[1]).toBe(picked);
  await expect.poll(() => sentBodies(yuan)).toEqual([expected]);
});

test('放大：钮和 Esc 缩回；放大着发送也缩回', async ({ page, yuan }) => {
  await openSpace(page, yuan);
  await rowOf(page, 'out-md').click();
  const preview = previewOf(page, '筛选标准.md');
  await expect(preview.locator('.preview h3, .preview h1, .preview h2').first()).toBeVisible();

  await preview.getByRole('button', { name: '放大' }).click();
  await expect(page.locator('section.file-preview[data-zoom]')).toHaveCount(1);
  await expect(preview.getByRole('button', { name: '缩小' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-zoom]')).toHaveCount(0);
  await expect(preview.getByRole('button', { name: '放大' })).toBeVisible();

  await preview.getByRole('button', { name: '放大' }).click();
  await preview.getByRole('button', { name: '缩小' }).click();
  await expect(page.locator('[data-zoom]')).toHaveCount(0);

  await preview.getByRole('button', { name: '放大' }).click();
  await expect(page.locator('[data-zoom]')).toHaveCount(1);
  yuan.llm.plan.push({ text: '收到。' });
  await preview.getByLabel('对这份产出说一句').fill('放大着说的');
  await preview.getByLabel('对这份产出说一句').press('Enter');
  await expect(page.locator('article.msg-banz').filter({ hasText: '放大着说的' })).toBeVisible();
  await expect(page.locator('[data-zoom]')).toHaveCount(0);
});

test('网页：iframe 里字看得见、脚本能跑；选中字能加到对话；放大后在 iframe 里按 Esc 缩回', async ({ page, yuan }) => {
  await openSpace(page, yuan);
  await rowOf(page, 'out-web').click();
  const web = previewOf(page, '本周数字.html');
  const frame = web.frameLocator('iframe.preview-web');
  await expect(frame.locator('h1')).toHaveText('本周数字');
  await frame.locator('#go').click();
  await expect(frame.locator('#pick')).toHaveText('那天完成 9 件');

  await frame.locator('#note').click({ clickCount: 3 });
  const pill = web.getByRole('button', { name: '加到对话' });
  await expect(pill).toBeVisible();
  await pill.click();
  await expect(web.locator('li.quote-card')).toHaveCount(1);
  await expect(web.locator('.quote-text')).toContainText('周四最多');
  await expect(web.getByLabel('评论')).toBeFocused();

  await web.getByRole('button', { name: '放大' }).click();
  await expect(web).toHaveAttribute('data-zoom', 'true');
  await frame.locator('#note').click();
  await page.keyboard.press('Escape');
  await expect(web).not.toHaveAttribute('data-zoom', 'true');
});

test('草稿不丢：返回列表再点开同一个文件，卡和评论还在；去掉这条后没了', async ({ page, yuan }) => {
  await openSpace(page, yuan);
  await rowOf(page, 'out-md').click();
  const preview = previewOf(page, '筛选标准.md');
  await preview.locator('.preview p', { hasText: '来源分层：' }).click({ clickCount: 3 });
  await preview.getByRole('button', { name: '加到对话' }).click();
  await page.keyboard.type('留着别丢');
  await expect(preview.locator('li.quote-card')).toHaveCount(1);

  await preview.getByRole('button', { name: '返回' }).click();
  await expect(preview).toHaveCount(0);
  await rowOf(page, 'out-md').click();
  const again = previewOf(page, '筛选标准.md');
  await expect(again.locator('li.quote-card')).toHaveCount(1);
  await expect(again.getByLabel('评论')).toHaveValue('留着别丢');
  await expect(again.locator('.quote-text')).toHaveText('来源分层：一手是 arXiv 和官方博客，二手是综述和媒体转述。');

  await again.getByRole('button', { name: '去掉这条' }).click();
  await expect(again.locator('li.quote-card')).toHaveCount(0);
});

// 工人交的网站多半不止一个文件：样式、脚本、图片、数据都在 index.html 旁边。
const SITE = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><link rel="stylesheet" href="css/site.css"><link rel="stylesheet" href="/css/root.css"></head><body>
<a id="skip" href="#main">跳到正文</a><a id="next" href="about.html">关于</a><h1>元</h1><img id="pic" src="img/dot.svg" alt=""><p id="main">正文</p><p id="data"></p><p id="lang"></p>
<script type="module" src="js/app.js"></script></body></html>`;
const SITE_FILES: Record<string, string> = {
  'css/site.css': '@import "more.css"; h1{color:rgb(1,2,3)}',
  'css/more.css': 'h1{letter-spacing:7px}',
  'css/root.css': '#main{color:rgb(4,5,6)}',
  'img/dot.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"/>',
  'js/app.js': "import { word } from './word.js'; localStorage.setItem('lang', word); document.getElementById('lang').textContent = localStorage.getItem('lang'); document.getElementById('data').textContent = (await (await fetch('data.json')).json()).n;",
  'js/word.js': "export const word = '中文';",
  'data.json': '{"n":"九件"}',
  'about.html': '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="css/site.css"><h1>关于页</h1><p id="who">这一段也能选。</p>',
};

test('网站：旁边的样式、脚本、图片、数据都读得到，锚点和别的页点得过去，缩略图也带样式', async ({ page, yuan }) => {
  const id = seedDoneTask(yuan, '网站', [['site', 'index.html', SITE]], ['index.html']);
  for (const [name, body] of Object.entries(SITE_FILES)) {
    const path = join(yuan.data, 'workspace', '网站', name);
    mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, body);
  }
  await yuan.open(page);
  await openTaskDetail(page, id);
  await expect.soft(rowOf(page, 'site').frameLocator('iframe.out-web').locator('h1')).toHaveCSS('color', 'rgb(1, 2, 3)');
  await rowOf(page, 'site').click();
  const web = previewOf(page, 'index.html');
  const frame = web.frameLocator('iframe.preview-web');
  await expect.soft(frame.locator('h1')).toHaveCSS('color', 'rgb(1, 2, 3)');
  await expect.soft(frame.locator('h1')).toHaveCSS('letter-spacing', '7px');
  await expect.soft(frame.locator('#main')).toHaveCSS('color', 'rgb(4, 5, 6)');
  await expect.soft(frame.locator('#pic')).toHaveJSProperty('naturalWidth', 40);
  await expect.soft(frame.locator('#lang')).toHaveText('中文');
  await expect.soft(frame.locator('#data')).toHaveText('九件');
  await frame.locator('#skip').click();
  await expect.soft(frame.locator('h1')).toHaveText('元');
  await frame.locator('#next').click();
  await expect(frame.locator('h1')).toHaveText('关于页');
  await frame.locator('#who').click({ clickCount: 3 });
  await expect(web.getByRole('button', { name: '加到对话' })).toBeVisible();
});
