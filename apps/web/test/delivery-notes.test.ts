import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DeliveryNotes } from '../src/task-thread.tsx';

const html = (notes: Parameters<typeof DeliveryNotes>[0]['notes']) => renderToStaticMarkup(createElement(DeliveryNotes, { notes }));

it('没有提醒就什么都不画', () => { expect(html([])).toBe(''); });
it('工人说明未完成的和可能未完成的分两组，各自只放自己那几条', () => {
  const out = html([{ item: '导出按钮', why: '改动里只有命令', disclosed: false }, { item: '英文版', why: '工人说没时间', disclosed: true }]);
  const missing = /<section[^>]*data-notes="missing"[^>]*>(.*?)<\/section>/.exec(out)?.[1] ?? ''; const disclosed = /<section[^>]*data-notes="disclosed"[^>]*>(.*?)<\/section>/.exec(out)?.[1] ?? '';
  expect(missing).toContain('可能未完成'); expect(missing).toContain('导出按钮'); expect(missing).toContain('改动里只有命令'); expect(missing).not.toContain('英文版');
  expect(disclosed).toContain('工人说明未完成'); expect(disclosed).toContain('英文版'); expect(disclosed).not.toContain('导出按钮');
});
it('只有一类时只画那一组', () => {
  const out = html([{ item: '英文版', why: '工人说没时间', disclosed: true }]);
  expect(out).toContain('工人说明未完成'); expect(out).not.toContain('可能未完成');
});
