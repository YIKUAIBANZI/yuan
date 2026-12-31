import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MessageSearchResponse, MessagesResponse } from '@yuan/shared';
import { expect, it, vi } from 'vitest';
import { insertConv } from '../src/conversations/store.ts';
import { syncArchiveIndex } from '../src/memory/search-index.ts';
import { forgetFixture } from './forget-fixture.ts';
import { boardClient, present } from './helpers.ts';
import { memoryFixture } from './memory-fixture.ts';
import { platform } from '../src/platform/index.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

async function setup<F extends ReturnType<typeof memoryFixture>>(f: F) {
  const client = await boardClient(f.dataDir, 8765, f.send);
  const search = async (q: string, limit?: number) => (await (await client(`/api/messages/search?q=${encodeURIComponent(q)}${limit === undefined ? '' : `&limit=${limit}`}`)).json() as MessageSearchResponse).hits;
  return { ...f, client, search };
}

it('搜聊过的话：两个字和长一点的词都搜得到，新的在前，片段带着命中，工具摘要和定时提示词不出现', async () => {
  const f = await setup(memoryFixture());
  const conv = insertConv(f.ledger.db, { kind: 'side', parent: 'main', title: '装修', at: new Date().toISOString() });
  const long = f.writer.user(`${'前'.repeat(200)}阳台要装晾衣架${'后'.repeat(200)}`);
  const reply = f.writer.assistant('阳台的晾衣架量过尺寸了', 't1', [long.event_id], 'thr-main', undefined, undefined, undefined, undefined, { conv: conv.id });
  f.writer.toolSummary('{"note":"晾衣架"}', 't1', 'op1');
  f.writer.user('定时：看看晾衣架', 'thr-main', 'schedule:x');
  for (const q of ['晾衣', '晾衣架', '衣架']) expect((await f.search(q)).map(h => h.event_id), q).toEqual([reply.event_id, long.event_id]);
  const [first, second] = await f.search('晾衣架');
  expect(first).toMatchObject({ conv: conv.id, conv_title: '装修', actor: 'yuan', at: reply.occurred_at });
  expect(second).toMatchObject({ conv: 'main', conv_title: f.config.agent.name, actor: 'banz' });
  expect(second?.snippet).toContain('晾衣架');
  expect([...second?.snippet ?? ''].length).toBeLessThanOrEqual(60);
  expect(await f.search('晾衣架', 1)).toHaveLength(1);
  // 左栏只画两行：词在句尾，也要排在片段开头那一截里。
  f.writer.user('可以排。先要你定几样：从哪出发、几号走、玩几天、几个人、住哪一带，最后是预算大概多少');
  expect((await f.search('预算'))[0]?.snippet).toBe('…人、住哪一带，最后是预算大概多少');
  // 之后新说的话接着搜得到；引号、百分号、下划线按字面算。
  const late = f.writer.user('折扣写的是 100% "真的"');
  expect((await f.search('0%')).map(h => h.event_id)).toEqual([late.event_id]);
  expect((await f.search('"真的"')).map(h => h.event_id)).toEqual([late.event_id]);
  expect(await f.search('_')).toEqual([]);
  expect(await f.search('  ')).toEqual([]);
});

it('改写过的流水重新建索引，删掉的行搜不到', async () => {
  const f = await setup(memoryFixture());
  const kept = f.writer.user('留下的香菜');
  f.writer.user('要删的香菜');
  expect(await f.search('香菜')).toHaveLength(2);
  const dir = join(f.dataDir, 'archive', kept.recorded_at.slice(0, 4), kept.recorded_at.slice(5, 7));
  const file = join(dir, present(readdirSync(dir)[0]));
  writeFileSync(`${file}.new`, `${readFileSync(file, 'utf8').split('\n').filter(l => l && !l.includes('要删的')).join('\n')}\n`);
  platform.files.rename(`${file}.new`, file);
  expect((await f.search('香菜')).map(h => h.event_id)).toEqual([kept.event_id]);
  appendFileSync(file, '半行');
  expect(await f.search('香菜')).toHaveLength(1);
});

it('走完忘掉之后搜不到，账本文件里也没有原文', async () => {
  const f = await setup(forgetFixture());
  const inDb = (text: string) => ['ledger.db', 'ledger.db-wal'].map(name => join(f.dataDir, name)).filter(existsSync).some(path => readFileSync(path).includes(text));
  expect((await f.search('外贸')).length).toBeGreaterThan(0);
  expect((await f.search('要删除的原话')).length).toBeGreaterThan(0);
  expect(inDb('要删除的原话')).toBe(true);
  const { proposal } = await f.propose();
  expect(f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal)).toMatchObject({ ok: true });
  for (const gone of ['外贸', '要删除的原话']) expect(inDb(gone), gone).toBe(false);
  expect(await f.search('外贸')).toEqual([]);
  expect(await f.search('要删除的原话')).toEqual([]);
  expect((await f.search('跑步')).length).toBeGreaterThan(0);
  expect(inDb('要删除的原话')).toBe(false);
});

it('启动时把已有的流水整个建进索引；聊天栏往前往后翻页照旧', async () => {
  const f = await setup(memoryFixture());
  const said = Array.from({ length: 7 }, (_, i) => f.writer.user(`第${i}句旧话`));
  syncArchiveIndex(f.ledger);
  expect(f.ledger.db.prepare('SELECT COUNT(*) FROM archive_index').pluck().get()).toBe(7);
  const page = async (query: string) => await (await f.client(`/api/messages${query}`)).json() as MessagesResponse;
  const ids = async (query: string) => (await page(query)).messages.map(m => m.event_id);
  const id = (i: number) => present(said[i]).event_id;
  const seq = (i: number) => present(said[i]).device_seq;
  expect(await ids('?limit=3')).toEqual([id(4), id(5), id(6)]);
  expect(await ids(`?before=${seq(4)}&limit=2`)).toEqual([id(2), id(3)]);
  expect(await ids(`?after=${seq(4)}&limit=5`)).toEqual([id(5), id(6)]);
  expect(await ids(`?around=${id(3)}&limit=3`)).toEqual([id(2), id(3), id(4)]);
  const next = f.writer.user('新的一句');
  expect(await ids('?limit=1')).toEqual([next.event_id]);
  expect(await page('?limit=1')).toMatchObject({ older: true, newer: false });
});
