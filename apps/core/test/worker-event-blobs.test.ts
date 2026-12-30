import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { taskStep } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { present } from './helpers.ts';

let dir: string; let ledger: Ledger; let tickets: Tickets; let assignment: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yuan-blobs-')); ledger = new Ledger(dir); tickets = new Tickets(ledger);
  const ticket = tickets.dispatch('op', { title: '看图', goal: '看图', repo: dir, worker: 'claude-code', threadId: 'thread', nodeId: 'mac' });
  assignment = present(tickets.latest(ticket.id)).id;
});
afterEach(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

const image = (kb: number) => randomBytes(kb * 1024).toString('base64');
const note = (kb: number) => `[二进制约 ${kb} KB，没存]`;
const save = (payload: unknown) => tickets.event(assignment, 'tool_result', payload);
const data = image(300);
const head = data.slice(0, 64);
const base = { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', title: 'Read shot.png', status: 'completed' };

/** 同一张图按各家的样子重复几遍；`blob` 换成说明就是账本里该留下的样子。 */
const shapes: Record<string, (blob: string, url: string) => unknown> = {
  'claude-code': (blob) => ({
    ...base,
    content: [{ type: 'content', content: { type: 'image', data: blob, mimeType: 'image/png' } }],
    rawOutput: [{ type: 'image', source: { type: 'base64', data: blob, media_type: 'image/png' } }],
    _meta: { claudeCode: { toolName: 'Read', toolResponse: { type: 'image', file: { base64: blob, type: 'image/png', originalSize: 307200 } } } },
  }),
  'codex 的 result 字符串': (blob) => ({ ...base, content: [{ type: 'content', content: { type: 'image', data: blob, mimeType: 'image/png' } }], rawOutput: { result: blob } }),
  'codex 的 result.content': (blob) => ({ ...base, content: [{ type: 'content', content: { type: 'image', data: blob, mimeType: 'image/png' } }], rawOutput: { result: { content: [{ type: 'image', data: blob }] } } }),
  '带 data: 前缀': (_blob, url) => ({ ...base, content: [{ type: 'content', content: { type: 'image', data: url, mimeType: 'image/png' } }], rawOutput: { image_url: url } }),
};

it.each(Object.entries(shapes))('工人读图，账本里只记有多大、不存图本身：%s', (_name, shape) => {
  const payload = shape(data, `data:image/png;base64,${data}`);
  // 原样存会有几百 KB，下面的长度断言因此能分出改没改。
  expect(JSON.stringify(payload).length).toBeGreaterThan(400_000);
  const stored = save(payload).payload;
  expect(stored.length).toBeLessThan(2000);
  expect(stored).not.toContain(head);
  expect(JSON.parse(stored)).toEqual(shape(note(300), note(300)));
});

it('文字、代码、小图标和命令一个字不改地进账本', () => {
  const icon = randomBytes(3000).toString('base64');
  expect(icon).toHaveLength(4000);
  const payload = {
    ...base,
    rawInput: { command: ['/bin/zsh', '-lc', 'pnpm test -- --reporter=verbose'], cwd: '/repo/app' },
    content: [{ type: 'content', content: { type: 'text', text: '账本里这段话要原样留着。'.repeat(3000) } }],
    rawOutput: { stdout: 'const answer = 42; // ok\n\treturn answer + 1;\n'.repeat(1000), exit_code: 0 },
    icon, iconUrl: `data:image/png;base64,${icon.slice(0, 3000)}`,
  };
  expect(JSON.parse(save(payload).payload)).toEqual(payload);
});

it('展开一步：文字照常看得到、不冒出二进制说明；只有图的那步仍然没有输出', () => {
  const picture = { type: 'content', content: { type: 'image', data, mimeType: 'image/png' } };
  const rawPicture = { type: 'image', source: { type: 'base64', data, media_type: 'image/png' } };
  const mixed = save({
    ...base,
    content: [{ type: 'content', content: { type: 'text', text: '截图已保存到 shot.png' } }, picture],
    rawOutput: [{ type: 'text', text: '截图已保存到 shot.png' }, rawPicture],
  });
  expect(taskStep([mixed]).output).toBe('截图已保存到 shot.png');
  const only = save({ ...base, toolCallId: 'call-2', content: [picture], rawOutput: [rawPicture] });
  expect(taskStep([only])).not.toHaveProperty('output');
});
