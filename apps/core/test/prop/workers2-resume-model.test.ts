import { expect, it } from 'vitest';
import { requestSteer } from '../../src/ledger/steers.ts';
import { present } from '../helpers.ts';
import { forAll } from './kit.ts';
import { rig } from './workers2-rig.ts';

const MODELS = ['opus', 'sonnet', 'haiku', 'fable'] as const;

it('续跑多少次、全局默认型号怎么变，每一轮用的都是开头那轮的型号', async () => {
  // 工人报告实际型号：点了名就是它；没点名，新开用当时的默认，续跑会读全局设置。
  let global = 'opus'; const effective: (string | null)[] = []; let drift: string | null = null;
  const r = rig(
    (round) => { if (drift) round.input.onEvent('init_verified', { model: drift }); },
    (input) => { const model = input.model ?? global; effective.push(model); return model; },
  );
  let n = 0;
  const seen = { unnamed: 0, named: 0, changed: 0 };
  await forAll((d) => ({
    named: d.int(0, 3) === 0 ? d.pick(MODELS) : null,
    rounds: d.list(() => ({ global: d.pick(MODELS), drift: d.int(0, 3) === 0 ? d.pick(MODELS) : null }), 2, 4),
  }), async ({ named, rounds }) => {
    const ticket = r.dispatch(`m${n++}`);
    if (named) r.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.model',?) WHERE id=?").run(named, ticket.id);
    effective.length = 0;
    for (const [i, step] of rounds.entries()) {
      global = step.global; drift = i ? step.drift : null;
      if (i === 0) await r.run('start_assignment', ticket.id);
      else {
        requestSteer(r.ledger, { ticketId: ticket.id, source: 'card', op: `${ticket.id}-${i}`, text: '接着做' });
        await r.run('send_steer', ticket.id); await r.settled(ticket.id);
        await r.run('resume', ticket.id);
        expect(present(r.rounds.at(-1)).input.externalId).toBeDefined();
      }
    }
    present(r.rounds.at(-1)).end(); await r.settled(ticket.id);
    expect(effective).toEqual(rounds.map(() => named ?? rounds[0]?.global));
    if (named) seen.named++; else seen.unnamed++;
    if (!named && rounds.some((s) => s.global !== rounds[0]?.global)) seen.changed++;
  }, { runs: 6 });
  expect(Math.min(seen.unnamed, seen.named, seen.changed)).toBeGreaterThan(0);
});
