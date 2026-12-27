import { expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('./intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { FileCard, FileCards, revealFile } from '../src/file-card.tsx';
import { fileUrl } from '../src/file-url.ts';
import { click, mount, nodes } from './intro-harness.ts';

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
it('编码文件 ID，reveal 的失败有结果', async () => {
  expect(fileUrl('a/b #?%', '/raw')).toBe('/api/files/a%2Fb%20%23%3F%25/raw');
  const read = vi.fn().mockResolvedValue(new Response(null, { status: 500 }));
  expect(await revealFile(read, 'a/b')).toBe(false);
  expect(read).toHaveBeenCalledWith('/api/files/a%2Fb/reveal', { method: 'POST' });
  expect(await revealFile(() => Promise.reject(new Error('offline')), 'x')).toBe(false);
});
it.each([
  [404, null, 'error', '读取失败'],
  [200, { exists: false }, false, '已不存在'],
] as const)('%s 响应区分接口错误和磁盘缺失', async (status, body, _value, label) => {
  const read = async () => new Response(body ? JSON.stringify(body) : null, { status });
  const cards = mount(FileCards as never, { files: [{ id: 'a/b', name: 'a', size: 1 }], read, openId: null, onOpen: () => {} } as never);
  await cards.settle();
  const html = renderToStaticMarkup(cards.tree as ReactElement);
  expect(html).toContain(label); expect(html).not.toContain('<button');
});
it('初始状态显示大小和按钮', () => {
  const html = renderToStaticMarkup(createElement(FileCard, { file: { id: 'x', name: 'x', size: 1 }, onOpen: () => {}, onReveal: () => {} }));
  expect(html).toContain('1 B'); expect(html).toContain('<button'); expect(html).not.toContain('data-gone');
});
it('访达失败时在文件大小位置显示警报', async () => {
  const read = async (_path: string, init?: RequestInit) => new Response(JSON.stringify({ exists: true }), { status: init?.method === 'POST' ? 500 : 200 });
  const cards = mount(FileCards as never, { files: [{ id: 'x', name: 'x', size: 1 }], read, openId: null, onOpen: () => {} } as never);
  await cards.settle();
  click(nodes(cards.tree).find(e => e.props['aria-label'] === '在访达中显示'));
  await cards.settle();
  expect(renderToStaticMarkup(cards.tree as ReactElement)).toContain('class="file-size" role="alert">无法打开</span>');
});
it('卸载后忽略文件状态响应', async () => {
  let resolve!: (response: Response) => void;
  const read = () => new Promise<Response>(r => { resolve = r; });
  const cards = mount(FileCards as never, { files: [{ id: 'x', name: 'x', size: 1 }], read, openId: null, onOpen: () => {} } as never);
  cards.unmount(); resolve(new Response(JSON.stringify({ exists: false }))); await flush();
  expect(renderToStaticMarkup(cards.tree as ReactElement)).not.toContain('已不存在');
});
