import { expect, it, vi } from 'vitest';
import { frontBudget } from '../src/agent/hands/front.ts';
import type { YuanTool } from '../src/agent/types.ts';
import { call } from './hands-fixture.ts';

const NUDGE = '这一轮你在前台已经动手';
const names = ['bash', 'read_file', 'web_search', 'mcp__browser__browser_click', 'mcp__chrome__browser_click', 'list_tasks'];
const turn = () => frontBudget(names.map((name) => ({ name, label: name, description: '', parameters: {}, execute: async () => ({ content: [{ type: 'text', text: '好' }], details: undefined }) }) as unknown as YuanTool));

it('命令、文件、搜索、浏览器合着数：第 3 次结果末尾提醒交给工人', async () => {
  const t = turn();
  expect(await call(t, 'bash', {})).toBe('好');
  expect(await call(t, 'read_file', {})).toBe('好');
  const third = await call(t, 'mcp__browser__browser_click', {});
  expect(third).toContain(NUDGE);
  expect(third).toContain('3 次');
  expect(third).toContain('dispatch_task');
});

it('看任务、用主人自己的 Chrome 不算：前者不占多久，后者工人接不了', async () => {
  const t = turn();
  for (let i = 0; i < 5; i++) for (const n of ['list_tasks', 'mcp__chrome__browser_click']) expect(await call(t, n, {})).toBe('好');
  expect(await call(t, 'bash', {})).toBe('好');
});

it('过了 60 秒，第 2 次就提醒；新一轮从零数', async () => {
  const t = turn();
  const now = Date.now();
  const spy = vi.spyOn(Date, 'now').mockReturnValue(now);
  expect(await call(t, 'web_search', {})).toBe('好');
  spy.mockReturnValue(now + 61_000);
  expect(await call(t, 'web_search', {})).toContain(NUDGE);
  spy.mockRestore();
  expect(await call(turn(), 'web_search', {})).toBe('好');
});
