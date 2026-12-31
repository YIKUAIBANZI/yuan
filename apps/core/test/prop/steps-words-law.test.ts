import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, test } from 'vitest';
import { doingText, stepSummary } from '@yuan/shared';
import { describeStep } from '../../src/agent/steps.ts';
import { everyOne, product } from './kit.ts';
import { fileURLToPath } from 'node:url';

// 注册表：源码里每个「name 跟着 label」的工具声明，新加的工具自动进来。浏览器和电脑那几家是外部服务的名字，不算。
const SERVERS = new Set(['computer', 'browser', 'profile', 'chrome']);
function registered(): string[] {
  const root = fileURLToPath(new URL('../../src/', import.meta.url));
  const found = new Set(['read_file', 'write_file', 'bash']);
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    // commands/ 和终端界面里的是斜杠命令，不是元的工具。
    if (!file.endsWith('.ts') || file.startsWith('commands') || file.startsWith(join('chat', 'tui'))) continue;
    for (const m of readFileSync(join(root, file), 'utf8').matchAll(/\bname:\s*'([a-z][a-z_]*)',\s*label:/g)) found.add(m[1] as string);
  }
  return [...found].filter(n => !SERVERS.has(n)).sort();
}
const TOOLS = registered();
const leaks = (words: string, tool: string) => new RegExp(`(?<![a-z_])${tool}(?![a-z_])|[a-z]_[a-z]`).test(words);
const lookups = { ticketTitle: () => '一件事' };

const STATES = ['done', 'failed', 'running'] as const;

function summaryLaw([tool, status, times]: [string, (typeof STATES)[number], number]) {
  const steps = Array.from({ length: times }, () => ({ tool, title: '名字', status }));
  const words = stepSummary(steps);
  expect(words).not.toBe('');
  expect(leaks(words, tool), words).toBe(false);
  expect(leaks(doingText(tool, {}), tool), doingText(tool, {})).toBe(false);
}
const rowLeaks = () => TOOLS.filter(tool => {
  const { verb, title } = describeStep(tool, {}, undefined, lookups);
  return leaks(`${verb} ${title}`, tool);
});

it('每个工具在汇总那一行和正在做的那句里都不露内部名', () => {
  expect(TOOLS.length).toBeGreaterThan(50);
  for (const must of ['dispatch_task', 'get_quota', 'create_bot', 'hand_back', 'send_file', 'web_search']) expect(TOOLS).toContain(must);
  const n = everyOne(product(TOOLS, STATES, [1, 2]), summaryLaw);
  expect(n).toBe(TOOLS.length * 6);
});

test('展开后每一步都不露内部名', () => {
  expect(rowLeaks()).toEqual([]);
});
