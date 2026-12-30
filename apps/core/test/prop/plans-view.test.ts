import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { finalFiles, planView } from '../../src/agent/plans.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { everyOne, product } from './kit.ts';

const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-planview-'));
const ledger = new Ledger(dir);
afterAll(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
const db = ledger.db;
const NOW = '2026-12-01T00:00:00.000Z';

/** 在账本里摆一张清单，看完退回去。 */
function withPlan<T>(steps: { key: string; after: string[]; outputs?: string[] | undefined }[], revisions: string[], look: () => T): T {
  db.exec('SAVEPOINT p');
  try {
    db.prepare("INSERT INTO plans (id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES ('p','t','thr-main','turn-own','[]','active',1,?,?)").run(NOW, NOW);
    steps.forEach((s, i) => {
      const ticket = s.outputs && `tkt-${s.key}`;
      if (ticket) db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES (?,'t','g','ended',?,?,?)")
        .run(ticket, JSON.stringify({ hand: { outputs: s.outputs?.map((path) => ({ path, what: '' })), checks: [], open: [], decisions: [], summary: '' } }), NOW, NOW);
      db.prepare("INSERT INTO plan_steps (id,plan_id,key,position,title,expect,spec,after,status,ticket_id,updated_at) VALUES (?,'p',?,?,'t','e',?,?,'passed',?,?)")
        .run(`p:${s.key}`, s.key, i, JSON.stringify({ bot: '岗' }), JSON.stringify(s.after), ticket ?? null, NOW);
    });
    revisions.forEach((turn, i) => db.prepare("INSERT INTO plan_revisions (op_id,plan_id,rev,turn_id,diff,at) VALUES (?,'p',?,?,?,?)").run(`op${i}`, i + 1, turn, JSON.stringify({ added: [], changed: [], removed: [] }), NOW));
    return look();
  } finally { db.exec('ROLLBACK TO p'); db.exec('RELEASE p'); }
}

it('穷举四步以内的接力图和各步交的文件：只要有步交过文件，给的就是离终点最近那一层的文件，不重复', () => {
  const keys = ['a', 'b', 'c', 'd'];
  const outputs: (string[] | undefined)[] = [undefined, [], ['甲', '乙']];
  let cases = 0, deeper = 0, merged = 0;
  for (const n of [1, 2, 3, 4]) {
    const edges = keys.slice(0, n).flatMap((to, i) => keys.slice(0, i).map((from) => [from, to] as const));
    for (let mask = 0; mask < 2 ** edges.length; mask++) {
      const picked = edges.filter((_, i) => mask & (1 << i));
      // 独立的算法：一步到各个终点的每条路的长度。
      const depths = new Map<string, Set<number>>();
      for (const key of keys.slice(0, n).reverse()) {
        const next = picked.filter(([from]) => from === key).map(([, to]) => to);
        depths.set(key, new Set(next.length ? next.flatMap((to) => [...depths.get(to) as Set<number>].map((x) => x + 1)) : [0]));
      }
      for (const outs of product(...keys.slice(0, n).map(() => outputs) as [typeof outputs])) {
        const given = outs as unknown as (string[] | undefined)[];
        const steps = keys.slice(0, n).map((key, i) => ({ key, after: picked.filter(([, to]) => to === key).map(([from]) => from), outputs: given[i]?.map((f) => (f === '甲' ? '甲' : `${key}-${f}`)) }));
        let want: string[] = []; let at = 0;
        for (; at < n && !want.length; at++) want = [...new Set(steps.filter((s) => depths.get(s.key)?.has(at)).flatMap((s) => s.outputs ?? []))];
        const got = withPlan(steps, [], () => finalFiles(ledger, 'p'));
        expect([...got].sort(), JSON.stringify(steps)).toEqual([...want].sort());
        cases++; if (want.length && at > 1) deeper++; if (steps.filter((s) => depths.get(s.key)?.has(at - 1) && s.outputs?.includes('甲')).length > 1) merged++;
      }
    }
  }
  expect(cases).toBe(3 + 2 * 9 + 8 * 27 + 64 * 81);
  expect(deeper).toBeGreaterThan(500);
  expect(merged).toBeGreaterThan(100);
});

it('清单有几条修订记录都看得了，连一条没有也行：轮次号是最新那条的，没有就是清单自己的', () => {
  expect(everyOne([0, 1, 2, 3, 4], (n) => {
    const view = withPlan([{ key: 'a', after: [] }], Array.from({ length: n }, (_, i) => `turn-${i}`), () => planView(ledger, 'p'));
    expect(view.turn_id).toBe(n ? `turn-${n - 1}` : 'turn-own');
    expect(view.revisions).toHaveLength(n);
  })).toBe(5);
});
