import { expect, it, vi } from 'vitest';
vi.mock('react', async original => {
  const h = await import('./intro-hooks.ts');
  return { ...await original<typeof import('react')>(), useState: h.fakeUseState, useContext: () => null, useEffect: h.fakeUseEffect, useRef: (current: unknown) => ({ current }) };
});
const { mount, nodes, text, click } = await import('./intro-harness.ts');
const { TaskFiles, kindOf } = await import('../src/task-files.tsx');
const docs = [{ id: 'doc', name: 'report.md' }, { id: 'page', name: 'index.html' }];

it('任务文件：每个关键文档一张卡，点开预览；文件夹钮显示名字和个数，点了向 core 要打开', async () => {
  const read = vi.fn(async () => new Response(null, { status: 204 }));
  const onOpen = vi.fn();
  const m = mount(TaskFiles, { taskId: 't/1', docs, folder: '/tmp/yuan/调研', count: 7, read, openId: null, onOpen }); await m.settle();
  const cards = nodes(m.tree).filter(e => e.props['data-row-file']);
  expect(cards.map(e => e.props['data-row-file'])).toEqual(['doc', 'page']);
  expect(text(cards[0])).toContain('report.md');
  click(cards[1]); expect(onOpen).toHaveBeenCalledWith('page');
  const folder = nodes(m.tree).find(e => e.type === 'button' && e.props.title === '在访达中打开');
  expect(text(folder)).toContain('调研'); expect(text(folder)).toContain('7 个文件');
  click(folder); await m.settle();
  expect(read).toHaveBeenCalledWith('/api/tasks/t%2F1/folder', { method: 'POST' });
  expect(nodes(m.tree).some(e => e.props.role === 'alert')).toBe(false);
});

it('任务文件：文件夹已不存在就说一句；没有文档也没有文件夹就什么都不画；仓库任务写「代码」、不露目录名和个数', async () => {
  const read = vi.fn(async () => new Response(JSON.stringify({ error: '文件夹不在了' }), { status: 404 }));
  const m = mount(TaskFiles, { taskId: 't', docs: [], folder: '/x/repo', count: null, read, openId: null, onOpen: vi.fn() }); await m.settle();
  expect(nodes(m.tree).some(e => e.props['aria-label'] === '文档')).toBe(false);
  click(nodes(m.tree).find(e => e.props.title === '在访达中打开')); await m.settle();
  expect(text(nodes(m.tree).find(e => e.props.role === 'alert'))).toBe('文件夹已不存在');
  expect(text(m.tree)).not.toContain('个文件');
  expect(text(m.tree)).toContain('代码'); expect(text(m.tree)).not.toContain('repo');
  const empty = mount(TaskFiles, { taskId: 't', docs: [], folder: undefined, count: 0, read, openId: null, onOpen: vi.fn() });
  expect(empty.tree).toBeNull();
});

it('文件种类按扩展名，不分大小写', () => { expect(kindOf('Report.HTM')).toBe('web'); });
