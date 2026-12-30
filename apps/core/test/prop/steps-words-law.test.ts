import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, test } from 'vitest';
import { doingText, stepSummary } from '@yuan/shared';
import { describeStep } from '../../src/agent/steps.ts';
import { everyOne, product } from './kit.ts';

// 注册表：源码里每个「name 跟着 label」的工具声明，新加的工具自动进来。浏览器和电脑那几家是外部服务的名字，不算。
const SERVERS = new Set(['computer', 'browser', 'chrome']);
function registered(): string[] {
  const root = new URL('../../src/', import.meta.url).pathname;
  const found = new Set(['read_file', 'write_file', 'bash']);
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    // commands/ 里是斜杠命令，不是元的工具。
    if (!file.endsWith('.ts') || file.startsWith('commands')) continue;
    for (const m of readFileSync(join(root, file), 'utf8').matchAll(/\bname:\s*'([a-z][a-z_]*)',\s*label:/g)) found.add(m[1] as string);
  }
  return [...found].filter(n => !SERVERS.has(n)).sort();
}
const TOOLS = registered();
const leaks = (words: string, tool: string) => new RegExp(`(?<![a-z_])${tool}(?![a-z_])|[a-z]_[a-z]`).test(words);
const lookups = { ticketTitle: () => '一件事' };

// 已知露名的几个：少一个或多一个都会红。
const UNWORDED = ['setup_delivery_team'];
const UNROWED = ['cancel_plan', 'delegate_external_ai', 'get_quota', 'judge_step', 'list_learned', 'plan', 'set_role', 'setup_delivery_team', 'track_external_ai', 'undo_learned'];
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

it('除已知那一个外，每个工具在汇总那一行和正在做的那句里都不露内部名', () => {
  expect(TOOLS.length).toBeGreaterThan(50);
  for (const must of ['dispatch_task', 'get_quota', 'create_bot', 'hand_back', 'send_file', 'web_search']) expect(TOOLS).toContain(must);
  const worded = TOOLS.filter(t => !UNWORDED.includes(t));
  const n = everyOne(product(worded, STATES, [1, 2]), summaryLaw);
  expect(n).toBe((TOOLS.length - UNWORDED.length) * 6);
});

test.fails('每个工具在汇总那一行都不露内部名（现状：「使用了 1 次 setup_delivery_team」）', () => {
  everyOne(product(TOOLS, STATES, [1, 2]), summaryLaw);
});

it('展开后除已知那几个外，每个工具那一步都不露内部名', () => {
  expect(rowLeaks().filter(t => !UNROWED.includes(t))).toEqual([]);
});

test.fails('展开后每一步都不露内部名（现状：get_quota、plan、judge_step 等十个画成「用 get_quota」）', () => {
  expect(rowLeaks()).toEqual([]);
});
