import { z } from 'zod';
import type { Ledger } from '../../ledger/db.ts';
import { listWaits, openWait, settleWait } from '../../episodes/waits.ts';
import { dataBlock } from '../data.ts';
import type { YuanTool } from '../types.ts';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const ownerArgs = z.strictObject({ about: z.string().trim().min(1), missing: z.string().trim().min(1), due: day.optional(), id: z.string().trim().min(1).optional() });
const settleArgs = z.strictObject({ id: z.string().trim().min(1), outcome: z.enum(['resume', 'later', 'drop']), until: day.optional() });
const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });
const result = (details: unknown) => ({ content: [{ type: 'text' as const, text: dataBlock('tool_result', JSON.stringify(details)) }], details });

export function waitTools(deps: { ledger: Ledger; turnId: string; timezone: string; now: () => Date; changed: () => void }): YuanTool[] {
  return [{
    name: 'wait_owner', label: '等回话',
    description: '没有主人这句回话就走不下去时用：先把问题在回话里问出口，再调这个。他只看得到你的回话，missing 只进看板，所以问题本身要写在回话里。有说得过去的默认就按默认做、回话里说一声，不调这个；随口一问、他不答你也能接着做的也不调。一件事调一次：他一句话里有几件要问的，各调各的，about 各起各的名。about 是这件事的短名，十来个字，比如「韩国行程规划」。missing 用一句话写还缺什么，最要紧的在前，比如「出发城市、出发日期、几个人、预算」。他的话里带了时间就填 due（YYYY-MM-DD；只说了月份就填那个月 1 号）。他回了一部分、同一件事还得再问，就再调一次并带上那件事的 id。调完不用再说「记下了」「等你回」，这一轮别的事照常答完。',
    parameters: { type: 'object', properties: { about: { type: 'string' }, missing: { type: 'string' }, due: { type: 'string' }, id: { type: 'string' } }, required: ['about', 'missing'], additionalProperties: false },
    execute: async (_id, raw) => {
      const p = ownerArgs.safeParse(raw);
      if (!p.success) return say('参数不对：about 和 missing 各是一句话，due 写成 YYYY-MM-DD。');
      const id = openWait(deps.ledger, { turnId: deps.turnId, title: p.data.about, missing: p.data.missing, ...(p.data.due && { due: p.data.due }), ...(p.data.id && { id: p.data.id }), now: deps.now() });
      if (!id) return say(p.data.id ? `没有在等的 ${p.data.id}：可能写错了，或者已经了结。` : '这一轮没有主人的话，记不了');
      deps.changed();
      return result({ ok: true, id });
    },
  }, {
    name: 'list_waits', label: '看等回话',
    description: '看还在等主人回话的事，只读。晨报、收尾里只给现在该提的那几件。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => {
      const items = listWaits(deps.ledger, { turnId: deps.turnId, now: deps.now(), timezone: deps.timezone });
      return items.length ? result({ waits: items }) : say('没有等回话的事');
    },
  }, {
    name: 'settle_wait', label: '了结等回话',
    description: '主人对一件等回话的事有了说法时用。resume：他回了你要的，接着办；later：他说先放着，他说了哪天就填 until（YYYY-MM-DD），没说就七天后再提；drop：他说不做了。只照他的话调，不替他决定。晨报、收尾里发现他其实已经回过了，直接 resume，不用说。',
    parameters: { type: 'object', properties: { id: { type: 'string' }, outcome: { type: 'string', enum: ['resume', 'later', 'drop'] }, until: { type: 'string' } }, required: ['id', 'outcome'], additionalProperties: false },
    execute: async (_id, raw) => {
      const p = settleArgs.safeParse(raw);
      if (!p.success) return say('参数不对：outcome 是 resume、later 或 drop，until 写成 YYYY-MM-DD。');
      const ok = settleWait(deps.ledger, { id: p.data.id, outcome: p.data.outcome, ...(p.data.until && { until: p.data.until }), timezone: deps.timezone, now: deps.now() });
      if (!ok) return say(`没有在等的 ${p.data.id}：可能写错了，或者已经了结。`);
      deps.changed();
      return result({ ok: true, id: p.data.id, outcome: p.data.outcome });
    },
  }];
}
