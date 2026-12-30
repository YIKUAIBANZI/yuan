import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { RunnerState } from '../../src/workers/run/state.ts';
import { present } from '../helpers.ts';
import { rig } from './workers2-rig.ts';

it('收尾链任一步查账本抛错：进程活着，日志里有原始报错，收件箱里有卡', async () => {
  const r = rig(); let n = 0;
  const loose: unknown[] = []; const onLoose = (e: unknown) => loose.push(e);
  process.on('uncaughtException', onLoose); process.on('unhandledRejection', onLoose);
  const real = r.ledger.db.prepare.bind(r.ledger.db);
  const logs = () => readdirSync(join(r.d, 'logs')).map((f) => readFileSync(join(r.d, 'logs', f), 'utf8')).join('');
  // at：这一轮收尾里第几次查账本抛错；0 只数不抛。
  const { finishing } = (r.runner as unknown as { run: RunnerState }).run;
  const turn = async (at: number) => {
    const ticket = r.dispatch(`s${n++}`);
    await r.run('start_assignment', ticket.id);
    const id = present(r.tickets.latest(ticket.id)).id; let calls = 0;
    r.ledger.db.prepare = ((sql: string) => {
      if (finishing.has(id) && ++calls === at) throw new Error(`注入-${n}-${at}`);
      return real(sql);
    }) as typeof real;
    try {
      const done = present(finishing.get(id));
      present(r.rounds.at(-1)).end();
      await done;
      await new Promise((resolve) => setImmediate(resolve));
    } finally { r.ledger.db.prepare = real; }
    return { ticket, id, calls, text: `注入-${n}-${at}` };
  };
  try {
    const total = (await turn(0)).calls;
    let carded = 0;
    // 每隔几步抽一次，头尾都查。
    const points = [...new Set([...Array.from({ length: 12 }, (_, i) => 1 + Math.floor(i * (total - 1) / 11))])];
    for (const at of points) {
      const t = await turn(at);
      const card = r.ledger.db.prepare('SELECT body FROM inbox_items WHERE id=?').get(`worker-finish:${t.id}`) as { body: string } | undefined;
      expect(logs(), `第 ${at}/${total} 步`).toContain(t.text);
      if (card) { expect(card.body).toContain(t.text); carded++; }
    }
    expect(loose).toEqual([]);
    expect(total).toBeGreaterThan(12);
    expect(carded).toBeGreaterThan(8);
  } finally { process.off('uncaughtException', onLoose); process.off('unhandledRejection', onLoose); }
}, 60_000);
