import { expect, it } from 'vitest';
import { pageView } from '../src/agent/page-view.ts';

// 形状照 Playwright MCP 的回话：网址在前，快照是一段 yaml。
const page = (rows: string[], url = 'https://a.com/list') => `### Page\n- Page URL: ${url}\n### Snapshot\n\`\`\`yaml\n${rows.join('\n')}\n\`\`\``;
const item = (i: number) => `  - listitem "第 ${i} 项" [ref=e${i}]`;
const ROWS = ['- list "清单" [ref=e100]:', ...Array.from({ length: 20 }, (_, i) => item(i + 1))];
const view = (rows: string[], o: { before?: string; tool?: string; url?: string } = {}) => {
  const saved: string[] = [];
  const text = pageView({ text: page(rows, o.url), tool: o.tool ?? 'browser_click', ...(o.before !== undefined && { before: o.before }), save: (t) => { saved.push(t); return '/w/results/全页.txt'; } });
  return { text, saved };
};

it('点一下只改了一项：只给改过的那行和它上一级，别的项不重复给', () => {
  const rows = ROWS.map((r) => r === item(7) ? '  - listitem "第 7 项（已选）" [ref=e7]' : r);
  const { text } = view(rows, { before: page(ROWS) });
  expect(text).toContain('页面其余没变');
  expect(text).toContain('- list "清单" [ref=e100]:\n  - listitem "第 7 项（已选）" [ref=e7]');
  expect(text).toContain('- Page URL: https://a.com/list');
  expect(text).not.toContain('"第 3 项"');
  expect(text).not.toContain('"第 20 项"');
});

it('少了一项：写明没了哪项', () => {
  const { text } = view(ROWS.filter((r) => r !== item(5)), { before: page(ROWS) });
  expect(text).toContain('没了：');
  expect(text).toContain('"第 5 项"');
  expect(text).not.toContain('"第 6 项"');
});

it('什么都没变：只说页面没变化', () => {
  const { text } = view(ROWS, { before: page(ROWS) });
  expect(text).toContain('页面没变化，之前的编号照用');
  expect(text).not.toContain('listitem');
});

it('换了网址：给整页', () => {
  const next = page(ROWS, 'https://a.com/other');
  expect(view(ROWS, { before: page(ROWS), url: 'https://a.com/other' }).text).toBe(next);
});

it('一项挪了位置：说不清其余没变，给整页', () => {
  const rows = [...ROWS];
  [rows[2], rows[9]] = [rows[9] as string, rows[2] as string];
  expect(view(rows, { before: page(ROWS) }).text).toBe(page(rows));
});

it('主动 browser_snapshot：和上次一样也给整页', () => {
  expect(view(ROWS, { before: page(ROWS), tool: 'browser_snapshot' }).text).toBe(page(ROWS));
});

it('整页超过 8 千字：只给开头，写明怎么看后面，全文另存', () => {
  const rows = Array.from({ length: 600 }, (_, i) => item(i + 1));
  const { text, saved } = view(rows, { tool: 'browser_snapshot' });
  expect(text.length).toBeLessThan(9_000);
  expect(text).toContain('"第 1 项"');
  expect(text).not.toContain('"第 600 项"');
  expect(text).toContain(`整页共 ${rows.join('\n').length} 字`);
  expect(text).toContain('browser_find');
  expect(text).toContain('browser_snapshot 带 target');
  expect(text).toContain('read_file /w/results/全页.txt');
  expect(saved).toEqual([page(rows)]);
});
