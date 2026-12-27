import type { Page } from '@playwright/test';
import { test, expect } from './fixture.ts';
import type { Yuan } from './fixture.ts';
import { openTaskDetail, seedDoneTask } from './shared.ts';

const MD = `# 周报标题

见[一个链接](https://example.com/away)。

## 本周

- 第一条事项
- 第二条事项

这一句里有**加粗的词**。

\`\`\`js
const answer = 42;
\`\`\`

| 项 | 数 |
| --- | --- |
| 完成 | 9 |
`;
const TXT = '第一行原文\n第二行原文\n第三行原文\n';

async function openDocs(page: Page, yuan: Yuan, files: [string, string, string][], marked?: string[]) {
  const id = seedDoneTask(yuan, '调研', files, marked);
  await yuan.open(page);
  await openTaskDetail(page, id);
  await expect(page.locator(`aside#workspace button.doc-card[data-row-file=${files[0]?.[0]}]`)).toBeVisible();
}

const thumbOf = (page: Page, id: string) => page.locator(`aside#workspace button.doc-card[data-row-file=${id}] .out-thumb`);
test('Markdown 缩略图是排好版的一页：有标题、列表、粗体，看不到原文记号', async ({ page, yuan }) => {
  await openDocs(page, yuan, [['th-md', '周报.md', MD]]);
  const page1 = thumbOf(page, 'th-md').locator('> span.out-page');
  await expect(thumbOf(page, 'th-md')).toHaveAttribute('data-kind', 'md');
  await expect(page1.locator('h1, h2, h3, h4, h5, h6').first()).toBeVisible();
  await expect(page1.locator('li')).not.toHaveCount(0);
  await expect(page1.locator('strong')).toHaveText('加粗的词');
  await expect(page1.locator('.md-table table')).toHaveCount(1);
  const text = (await page1.textContent()) ?? '';
  expect(text).toContain('周报标题');
  expect(text).not.toMatch(/#|\*\*/);
});

test('Markdown 缩略图：代码块没有复制钮；点里面的链接不离开页面，而是打开预览', async ({ page, yuan }) => {
  await openDocs(page, yuan, [['th-md', '周报.md', MD]]);
  const page1 = thumbOf(page, 'th-md').locator('.out-page');
  await expect(page1.locator('a')).toHaveCount(1);
  await expect(page1.locator('pre')).toHaveCount(1);
  await expect(page.locator('.out-page .md-copy')).toHaveCount(0);

  const before = page.url();
  // 整块 inert，链接收不到点击，用坐标点下去，落到的是整张卡。
  const link = page1.locator('a');
  await expect(async () => {
    const b = await link.boundingBox();
    if (!b) throw new Error('没有找到缩略图里的链接');
    const hit = await page.evaluate(([x, y]: [number, number]) => document.elementFromPoint(x, y)?.closest('button.doc-card')?.getAttribute('data-row-file') ?? '', [b.x + b.width / 2, b.y + b.height / 2] as [number, number]);
    expect(hit).toBe('th-md');
    await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  }).toPass();
  await expect(page.locator('section.file-preview[aria-label="周报.md"]')).toBeVisible();
  expect(page.url()).toBe(before);
});

test('网页缩略图是那一页本身缩小的样子，脚本不跑，点它照样开预览', async ({ page, yuan }) => {
  await openDocs(page, yuan, [['th-web', '报告.html', '<h1>一句结论</h1><p id="p">原样</p><script>document.getElementById("p").textContent="脚本跑了"</script>']], ['报告.html']);
  const thumb = thumbOf(page, 'th-web');
  await expect(thumb.frameLocator('iframe.out-web').locator('h1')).toHaveText('一句结论');
  await expect(thumb.frameLocator('iframe.out-web').locator('p')).toHaveText('原样');
  await thumb.click();
  await expect(page.locator('section.file-preview[aria-label="报告.html"]')).toBeVisible();
});

test('txt 缩略图还是原文几行，没有排版页', async ({ page, yuan }) => {
  await openDocs(page, yuan, [['th-txt', '记事.txt', TXT]]);
  const thumb = thumbOf(page, 'th-txt');
  await expect(thumb).toHaveAttribute('data-kind', 'text');
  await expect(thumb.locator('> .out-lines')).toContainText('第一行原文');
  await expect(thumb.locator('.out-page')).toHaveCount(0);
});

test('.markdown 扩展名一样排版；任务详情里有文档卡，文件夹钮写着目录名和文件个数', async ({ page, yuan }) => {
  await openDocs(page, yuan, [['th-mk', '说明.markdown', MD]]);
  await expect(thumbOf(page, 'th-mk').locator('> span.out-page')).toBeVisible();
  await expect(page.locator('aside#workspace ul.doc-cards[aria-label="文档"]')).toBeVisible();
  await expect(page.locator('aside#workspace button.folder-btn')).toContainText('调研');
  await expect(page.locator('aside#workspace button.folder-btn')).toContainText('1 个文件');
});
