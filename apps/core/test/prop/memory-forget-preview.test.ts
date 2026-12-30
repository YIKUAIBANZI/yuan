import { expect, test, vi } from 'vitest';
import { boardClient } from '../helpers.ts';
import { forgetFixture } from '../forget-fixture.ts';
import { forAll } from './kit.ts';

vi.setConfig({ testTimeout: 60000 });
const post = (body: object): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('预览后任意写入：读过预览又没有相关新内容就能确认，有就报过期，旧口令作废', async () => {
  const seen = { done: 0, stale: 0, invalid: 0, refreshedThenDone: 0, unrelated: 0 };
  const f = forgetFixture(); const client = await boardClient(f.dataDir, 8765, f.send);
  let example = 0;
  await forAll(d => ({ first: d.bool(), lead: d.pick([[], ['read', 'issue', 'changed', 'confirm'], ['read', 'issue', 'match', 'confirm']] as const), steps: d.list(x => x.pick(['match', 'changed', 'other', 'read', 'read', 'issue', 'issue', 'confirm'] as const), 2, 8) }), async ({ first, lead, steps }) => {
    // 每个例子换一个词，账本和流水接着用。
    const term = `暗号${example++}号`; f.ledger.recordUser(f.writer.user(`记着 ${term}`));
    const { proposal } = await f.propose([term], `turn-${example}`);
    // 生成预览的那一轮照例还会再写几行。
    if (first) f.writer.user(`同轮回执：${term}`);
    /** 神谕：预览之后有没有新的相关内容；手里的口令是不是照现在这份预览签的。 */
    let dirty = first; let nonce = ''; let current = false; let refreshed = false; let n = 0; let done = false;
    const code = async (r: Response) => r.status === 200 ? 'ok' : ((await r.json()) as { code: string }).code;
    const act = async (step: (typeof steps)[number] | 'match'): Promise<void> => {
      if (step === 'match') { f.writer.user(`又提到${term} ${n++}`); dirty = true; }
      else if (step === 'changed') { await act('match'); await act('read'); }
      else if (step === 'other') { f.writer.user(`跑步 ${n++}`); f.writer.toolSummary('回执', 't', `op${n}`); seen.unrelated++; }
      else if (step === 'read') { expect((await client('/api/memory/forget/proposals')).status).toBe(200); if (dirty) { current = false; refreshed = true; dirty = false; } }
      else if (step === 'issue') {
        const r = await client('/api/privileged/memory/nonces', post({ proposal_id: proposal.id }));
        if (dirty) { expect(await code(r)).toBe('forget_preview_stale'); seen.stale++; }
        else { expect(r.status).toBe(200); nonce = ((await r.json()) as { nonce: string }).nonce; current = true; }
      } else if (nonce) {
        const got = await code(await client(`/api/privileged/memory/forget/${proposal.id}`, post({ nonce, confirm_method: 'session_nonce' })));
        nonce = '';
        if (!current) { expect(got).toBe('nonce_invalid'); seen.invalid++; }
        else if (dirty) { expect(got).toBe('forget_preview_stale'); seen.stale++; }
        else { expect(got).toBe('ok'); seen.done++; done = true; if (refreshed) seen.refreshedThenDone++; }
      }
    };
    for (const step of [...lead, ...steps]) { if (done) break; await act(step); }
    if (!done) for (const step of ['read', 'issue', 'confirm'] as const) await act(step);
    expect(done).toBe(true);
  }, { runs: 4, seed: 5 });
  expect(Object.entries(seen).filter(([, times]) => times === 0)).toEqual([]);
});
