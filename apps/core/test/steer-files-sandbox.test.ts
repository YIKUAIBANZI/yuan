// 沙盒开着时，仓库里干活的工人读得到主人补给这张票的文件本身，别的照旧读不到、写不了。
import { rmSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { WorkerStart } from '@yuan/shared';
import { requestSteer } from '../src/ledger/steers.ts';
import { fixture } from './m3-fixture.ts';
import { present, waitFor } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

vi.setConfig({ testTimeout: 60000 });

function rig(scene = 'cancel') {
  const starts: (WorkerStart & { allowRead: unknown[] })[] = [];
  const f = fixture(scene, (input, adapter) => {
    starts.push({ ...input, allowRead: structuredClone((input.sandbox as { filesystem: { allowRead: unknown[] } } | undefined)?.filesystem.allowRead ?? []) });
    return adapter.start(input);
  });
  let n = 0;
  const steer = (names: string[], ticketId = f.ticket.id, extra: { reopen?: boolean } = {}) =>
    requestSteer(f.ledger, { ticketId, text: '照这份改', uploads: names.map((name) => ({ name, bytes: Buffer.from(name) })), source: 'card', op: `op-${n++}`, ...extra });
  const inbox = (name: string) => join(realpathSync(f.d), 'workspace/inbox', name);
  const ask = async (name: string, rawInput: object, i = starts.length - 1) =>
    (await present(starts[i]).onPermission({ toolCall: { name, rawInput } }, true)).allow;
  const prompts = () => f.rows().filter((r) => r.method === 'session/prompt').length;
  const begin = async () => { await f.execute('start_assignment'); await waitFor(() => prompts() === 1, 15000); };
  return { f, starts, steer, inbox, ask, prompts, begin };
}

it.skipIf(platform.info.os === 'windows')('开工前补的话：这张票的文件能读，旁边的、别票的读不到，写不了；沙盒只多这几个文件', async () => {
  const { f, starts, steer, inbox, ask, begin } = rig();
  const other = f.tickets.dispatch('dispatch:other', { title: 'other', goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  steer(['别票.md'], other.id);
  steer(['稿子.md', '图.png']);
  writeFileSync(inbox('旁边.md'), 'x');
  await begin();

  const allowRead = present(starts[0]).allowRead;
  expect(allowRead.filter((p) => String(p).startsWith(inbox('')))).toEqual([inbox('稿子.md'), inbox('图.png')]);
  expect((present(starts[0]).sandbox as { filesystem: { allowWrite: string[]; denyRead: string[] } }).filesystem.allowWrite.join()).not.toContain('inbox');

  expect(await ask('Read', { file_path: inbox('稿子.md') })).toBe(true);
  // 账本里记的是没解开链接的那个写法，工人照着它读。
  expect(await ask('Read', { file_path: join(f.d, 'workspace/inbox/图.png') })).toBe(true);
  expect(await ask('Grep', { pattern: 'x', path: inbox('稿子.md') })).toBe(true);
  expect(await ask('Read', { file_path: inbox('旁边.md') })).toBe(false);
  expect(await ask('Read', { file_path: inbox('别票.md') })).toBe(false);
  expect(await ask('Grep', { pattern: 'x', path: inbox('') })).toBe(false);
  expect(await ask('Write', { file_path: inbox('稿子.md'), content: 'y' })).toBe(false);
  expect(await ask('Edit', { file_path: inbox('稿子.md') })).toBe(false);
});

it.skipIf(platform.info.os === 'windows')('文件换成链接、删了、忘了就不放', async () => {
  const { f, starts, steer, inbox, ask, begin } = rig();
  steer(['链.md', '删.md', '忘.md', '在.md']);
  writeFileSync(join(f.d, '别处.txt'), 'secret');
  rmSync(inbox('链.md')); symlinkSync(join(f.d, '别处.txt'), inbox('链.md'));
  rmSync(inbox('删.md'));
  f.ledger.db.prepare("DELETE FROM inbound_files WHERE name='忘.md'").run();
  await begin();
  expect(present(starts[0]).allowRead.map((p) => basename(String(p))).filter((p) => p.endsWith('.md'))).toEqual(['在.md']);
  for (const name of ['链.md', '删.md', '忘.md']) expect(await ask('Read', { file_path: inbox(name) }), name).toBe(false);
  expect(await ask('Read', { file_path: join(f.d, '别处.txt') })).toBe(false);
});

it.skipIf(platform.info.os === 'windows')('工人正在跑时补的话：打断续跑的那一轮读得到', async () => {
  const { f, starts, steer, inbox, ask, prompts, begin } = rig();
  await begin();
  expect(present(starts[0]).allowRead.join()).not.toContain('inbox');
  steer(['中途.md']);
  await f.execute('send_steer');
  await f.execute('resume');
  await waitFor(() => prompts() === 2, 15000);
  expect(present(starts[1]).allowRead).toEqual([...present(starts[0]).allowRead, inbox('中途.md')]);
  expect(await ask('Read', { file_path: inbox('中途.md') })).toBe(true);
});

it.skipIf(platform.info.os === 'windows')('做完的票接着做时补的话也读得到', async () => {
  const { f, starts, steer, inbox, ask, prompts, begin } = rig('commit');
  await begin();
  await waitFor(() => f.latest().status === 'completed', 15000);
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(f.ticket.id);
  steer(['再改.md'], f.ticket.id, { reopen: true });
  await f.execute('send_steer');
  await f.execute('resume');
  await waitFor(() => prompts() === 2, 15000);
  expect(present(starts[1]).allowRead).toContain(inbox('再改.md'));
  expect(await ask('Read', { file_path: inbox('再改.md') })).toBe(true);
});

it.skipIf(platform.info.os === 'windows')('起工人的半路上补的话进了这一轮的 prompt，文件也读得到', async () => {
  const { f, starts, steer, inbox, begin } = rig();
  f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.tools',json('[\"notes.search_notes\"]')) WHERE id=?").run(f.ticket.id);
  const tools = (f.runner as unknown as { run: { tools: { open: (input: unknown) => Promise<unknown> } } }).run.tools;
  const open = tools.open.bind(tools);
  vi.spyOn(tools, 'open').mockImplementation(async (input) => { steer(['半路.md']); return open(input); });
  await begin();
  expect(JSON.stringify(f.rows().find((r) => r.method === 'session/prompt'))).toContain('半路.md');
  expect(present(starts[0]).allowRead).toContain(inbox('半路.md'));
});

it.skipIf(platform.info.os === 'windows')('名字里带通配字符的不让它匹配到旁边的文件：Claude 不进沙盒、走 Read 工具', async () => {
  const { starts, steer, inbox, ask, begin } = rig();
  steer(['报价[1].md']);
  writeFileSync(inbox('报价1.md'), 'x');
  await begin();
  expect(present(starts[0]).allowRead.join()).not.toContain('报价');
  expect(await ask('Read', { file_path: inbox('报价[1].md') })).toBe(true);
  expect(await ask('Read', { file_path: inbox('报价1.md') })).toBe(false);
});

it('沙盒关着时不变', async () => {
  const { f, starts, steer, begin } = rig();
  f.workers.sandbox = false;
  steer(['稿子.md']);
  await begin();
  expect(present(starts[0]).sandbox).toBeUndefined();
});

it('严格目录里的仓库不跟着放', async () => {
  const { f, starts, steer, inbox, ask, begin } = rig();
  f.workers.strict_dirs.push(f.repo);
  steer(['稿子.md']);
  await begin();
  expect(present(starts[0]).allowRead.filter((p) => String(p).startsWith(inbox('')))).toEqual([]);
  expect(await ask('Read', { file_path: inbox('稿子.md') })).toBe(false);
});
