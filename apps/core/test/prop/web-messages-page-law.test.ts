import { expect, it } from 'vitest';
import { MAIN_CONV, RECENT_MESSAGES, type MessagesResponse } from '@yuan/shared';
import { createHttpApp, StreamHub } from '../../src/http/server.ts';
import { boardClient, present } from '../helpers.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { forAll } from './kit.ts';

it('任意取法拿到的都是本对话连续的一段，两头标记如实，翻到底拼回全部', async () => {
  const f = memoryFixture();
  const app = createHttpApp({ dataDir: f.dataDir, config: f.config, ledger: f.ledger, writer: f.writer, yuan: f.router, hub: new StreamHub(), port: () => 8765, convs: { has: () => true, failure: () => undefined, state: () => 'idle' } as never });
  const client = await boardClient(f.dataDir, 8765, (url, init) => app.request(url, init));
  // 参照：自己记下写过什么、哪些该进聊天栏。
  const written: { id: string; seq: number; conv: string; shown: boolean }[] = [];
  const convs = [MAIN_CONV, 'cnv-a', 'cnv-b'];
  const kinds = ['user', 'user', 'assistant', 'assistant', 'tool', 'task', 'schedule'] as const;
  for (let n = 0; n < 90; n++) {
    const conv = present(convs[(n * 7 + Math.floor(n / 5)) % 3]); const kind = present(kinds[(n * 3 + Math.floor(n / 4)) % kinds.length]);
    const of = conv === MAIN_CONV ? undefined : conv;
    const e = kind === 'user' ? f.writer.user(`话${n}`, 'thr-main', undefined, of)
      : kind === 'schedule' ? f.writer.user(`定时${n}`, 'thr-main', 'schedule:x', of)
      : kind === 'assistant' ? f.writer.assistant(`回${n}`, `turn-${n}`, [`in-${n}`], 'thr-main', undefined, undefined, undefined, undefined, { ...(of && { conv: of }) })
      : kind === 'tool' ? f.writer.toolSummary(`工具${n}`, `turn-${n}`, `op-${n}`, of)
      : f.writer.taskEvent(`任务${n}`, `evt-task-${n}`, 'tkt', of);
    written.push({ id: e.event_id, seq: e.device_seq, conv, shown: kind === 'user' || kind === 'assistant' });
  }
  const chat = (conv: string) => written.filter((w) => w.shown && w.conv === conv);
  const get = async (conv: string, query: string) => {
    const r = await client(`/api/messages?conv=${conv}${query}`);
    expect(r.status).toBe(200);
    return await r.json() as MessagesResponse;
  };
  const check = (page: MessagesResponse, all: string[], from: number, to: number) => {
    expect(page.messages.map((m) => m.event_id)).toEqual(all.slice(from, to));
    expect([page.older === true, page.newer === true]).toEqual([from > 0, to < all.length]);
  };
  const seen = { before: 0, after: 0, around: 0, none: 0, elsewhere: 0, inner: 0 };
  await forAll((d) => ({ conv: d.pick(convs), mode: d.pick(['before', 'after', 'around', 'none'] as const), seq: d.int(0, 95), target: d.int(0, written.length - 1), limit: d.pick([undefined, 1, 2, 3, 7, 200]) }), async (q) => {
    const list = chat(q.conv); const all = list.map((w) => w.id);
    const n = q.limit ?? (q.mode === 'none' ? RECENT_MESSAGES : 50);
    const extra = q.limit === undefined ? '' : `&limit=${q.limit}`;
    seen[q.mode]++;
    if (q.mode === 'none') { check(await get(q.conv, extra), all, Math.max(0, all.length - n), all.length); return; }
    if (q.mode === 'before') { const end = list.filter((w) => w.seq < q.seq).length; check(await get(q.conv, `&before=${q.seq}${extra}`), all, Math.max(0, end - n), end); return; }
    if (q.mode === 'after') { const start = list.filter((w) => w.seq <= q.seq).length; check(await get(q.conv, `&after=${q.seq}${extra}`), all, start, Math.min(all.length, start + n)); return; }
    const target = present(written[q.target]);
    const page = await get(q.conv, `&around=${target.id}${extra}`);
    const ids = page.messages.map((m) => m.event_id);
    const from = all.indexOf(present(ids[0]));
    expect(ids.length).toBeGreaterThan(0);
    check(page, all, from, from + ids.length);
    if (!target.shown || target.conv !== q.conv) seen.elsewhere++;
    // 目标或它之后第一条看得见的要在里面。
    const landing = list.find((w) => w.seq >= target.seq) ?? present(list.at(-1));
    expect(ids).toContain(landing.id);
    if (from > 0 && from + ids.length < all.length) seen.inner++;
  }, { runs: 400 });
  for (const count of Object.values(seen)) expect(count).toBeGreaterThan(30);
  for (const conv of convs) {
    const all = chat(conv).map((w) => w.id);
    expect(all.length).toBeGreaterThan(10);
    let page = await get(conv, `&around=${all[Math.floor(all.length / 2)]}&limit=3`);
    let got = page.messages;
    for (let p = page; p.older;) { p = await get(conv, `&before=${present(got[0]).device_seq}&limit=4`); got = [...p.messages, ...got]; }
    for (; page.newer;) { page = await get(conv, `&after=${present(got.at(-1)).device_seq}&limit=4`); got = [...got, ...page.messages]; }
    expect(got.map((m) => m.event_id)).toEqual(all);
  }
});
