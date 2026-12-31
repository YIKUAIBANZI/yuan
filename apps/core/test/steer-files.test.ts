// 给进行中的任务补话带文件：和发消息同一套上限、存同一个地方，路径交到工人手里。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { MAX_ATTACH_BYTES, MAX_ATTACH_FILES } from '@yuan/shared';
import { steerViewsFor } from '../src/ledger/steers.ts';
import { computeForgetScope } from '../src/memory/forget.ts';
import { fixture } from './m3-fixture.ts';
import { waitFor } from './helpers.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const file = (name: string, bytes: Buffer | string = 'x') => ({ name, data: Buffer.from(bytes).toString('base64') });
const rig = async (scene = 'commit') => {
  const f = fixture(scene); await f.auth();
  return { f, inbox: join(f.d, 'workspace/inbox'), steer: (body: object) => f.req(`/api/tasks/${f.ticket.id}/steer`, body) };
};

it('补话带文件：存进收件夹，气泡看得到文件、看不到路径行，工人的话里有路径', async () => {
  const { f, inbox, steer } = await rig();
  expect((await steer({ text: '照这份改', files: [file('稿子.md', '第二版')] })).status).toBe(202);
  const path = join(inbox, '稿子.md');
  expect(readFileSync(path, 'utf8')).toBe('第二版');
  expect(steerViewsFor(f.ledger, [f.ticket.id]).get(f.ticket.id)).toEqual([expect.objectContaining({ text: '照这份改', attachments: [expect.objectContaining({ name: '稿子.md', path })] })]);
  await f.execute('start_assignment');
  await waitFor(() => f.rows().some((r) => r.method === 'session/prompt'), 15000);
  const prompt = JSON.stringify(f.rows().find((r) => r.method === 'session/prompt')?.params);
  expect(prompt).toContain('照这份改'); expect(prompt).toContain(JSON.stringify(`[收到文件] ${path}`).slice(1, -1));
});

it('只有文件没有字也行；什么都没有、文件不对 400，太多太大 413，这几种都不存', async () => {
  const { f, inbox, steer } = await rig();
  expect((await steer({ files: [file('a.txt')] })).status).toBe(202);
  expect((await steer({ text: ' ', files: [] })).status).toBe(400);
  expect((await steer({ text: 'x', files: [{ name: '..', data: 'eA==' }] })).status).toBe(400);
  expect((await steer({ text: 'x', files: Array.from({ length: MAX_ATTACH_FILES + 1 }, (_, i) => file(`f${i}`)) })).status).toBe(413);
  expect((await steer({ text: 'x', files: [file('big', Buffer.alloc(MAX_ATTACH_BYTES + 1))] })).status).toBe(413);
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='failed' WHERE id=?").run(f.ticket.id);
  expect((await steer({ text: 'x', files: [file('late.txt')] })).status).toBe(409);
  expect(existsSync(join(inbox, 'late.txt'))).toBe(false);
  expect(f.ledger.db.prepare('SELECT name FROM inbound_files').pluck().all()).toEqual(['a.txt']);
});

it('忘掉流程扫得到补话带的文件', async () => {
  const { f, inbox, steer } = await rig();
  await steer({ text: '看这个', files: [file('note.txt', '蓝莓账本')] });
  const scope = computeForgetScope(f.d, f.ledger, ['蓝莓账本'], null);
  expect(scope.files.map((x) => x.file)).toContain(join(inbox, 'note.txt'));
});
