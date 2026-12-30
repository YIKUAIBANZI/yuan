// 落单前拦一下：像是旧任务、元又没说看过，就把旧票摆给它判；代码不替它定。
import type { Ledger } from '../../ledger/db.ts';
import { norm, relatedTickets, type Related } from '../../ledger/related.ts';
import { readArchive } from '../../memory/archive.ts';

export type MaybeSame = { ok: false; code: 'maybe_same'; reason: string; candidates: Related[] };
export type SameAsk = { by: 'dispatch' | 'plan' | 'bot'; title: string; /** 除主人原话以外，这一单写了什么。 */ text: (string | undefined)[]; repos: (string | null)[]; /** 参数里已经提到的旧票。 */ known: string[];
  /** 清单点名的项目：在那个目录里就地接着改，算看过了。 */ project?: string | undefined };
export const APART_FROM = { type: 'array', items: { type: 'string', minLength: 1 }, description: '看过、确定这次不是改它的旧任务票号；被 maybe_same 退回后再派时填' };

/** 主人这一轮的原话。来历里可能有定时来话（「先做」那一轮）：那是代码写的模板，不算。 */
export function ownerWords(dataDir: string, deviceId: string, srcEventIds: readonly string[]): string[] {
  const ids = new Set(srcEventIds);
  return readArchive(dataDir, deviceId).filter((e) => e.type === 'user_message' && ids.has(e.event_id) && !e.channel?.startsWith('schedule:')).map((e) => e.text);
}

// 三个工具能填的不一样，教它填的也不一样。
const NEXT = {
  dispatch: `- 不用，就是改那一份：照它后面写的续，不另派。
- 要，多交一份新的：再派一次，同一个项目的 project 填它的项目名；要用它的内容填 refs。
- 几份合成一份、一起收：再派一次，填 inputs。`,
  plan: `- 不用，就是改那一份：一步能做完的照它后面写的续，不列清单；要分几步的再列一次，project 填它的项目名，在原件上改。
- 要，多交一份新的：再列一次，同一个项目的 project 填它的项目名；工人的步骤要用它的内容填 refs。`,
  bot: `- 不用，就是改那一份：照它后面写的续；主人点名换这个专岗做的，再交一次，continue_from 填它的票号。
- 要，多交一份新的：再交一次；要用它的内容，把摘录写进 context。`,
};

export const candidateLine = (c: Related): string => `- 「${c.title}」（${[c.state, ...c.project === undefined ? [] : [`项目 ${c.project}`], ...c.files.length ? [`交了 ${c.files.join('、')}`] : []].join('，')}）：${c.how}`;

export function maybeSame(o: { ledger: Ledger; dataDir: string; deviceId: string; srcEventIds: readonly string[]; conv?: string | undefined }, ask: SameAsk): MaybeSame | undefined {
  const text = [...ownerWords(o.dataDir, o.deviceId, o.srcEventIds), ask.title, ...ask.text].filter(Boolean).join('\n');
  // 提了接着做的那张，它一路接下来的也算提过。
  const up = o.ledger.db.prepare("SELECT json_extract(mandate,'$.continue_from.ticket_id') FROM tickets WHERE id=?").pluck();
  const known = new Set(ask.known);
  for (const id of known) { const from = up.get(id) as string | null | undefined; if (from) known.add(from); }
  const seen = (c: Related) => known.has(c.ticket_id) || (ask.project !== undefined && c.project !== undefined && norm(ask.project) === norm(c.project));
  const candidates = [...new Set(ask.repos)].flatMap((repo) => relatedTickets(o.ledger, { text, title: ask.title, repo, srcEventIds: o.srcEventIds, conv: o.conv })).slice(0, 3);
  if (candidates.every(seen)) return undefined;
  return { ok: false, code: 'maybe_same', candidates, reason: `还没派。这些旧任务可能就是主人说的那件：
${candidates.map(candidateLine).join('\n')}
先想：做完以后，旧的那份还要单独留着、单独收吗？
${NEXT[ask.by]}
- 不相干，或主人说了分开做：再派一次。
再派时把上面看过的票号都填进 apart_from。分不清主人指哪一份、改错会坏事时才问他，问之前不派。` };
}
