import type { Ledger } from '../ledger/db.ts';
import { turnEpisode } from '../episodes/episodes.ts';
import { asks, CLAUSE_BREAK, refusalAt } from './clause.ts';
import { classifySteerText } from './steer-text.ts';

// 主人这次明说要推、要合、要发布时，元把他那句原话填进 asked；在这件事里主人亲口说过，那一小句不是在否定、不是在问，后来也没收回，才算他点了头。
// 只认聊天来的话：工人汇报、定时任务、网页内容都不是主人这次开口。
const EDGE = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu;
const trim = (s: string) => s.replace(EDGE, '');
const fold = (s: string) => s.normalize('NFKC').toLowerCase();
const squeeze = (s: string) => fold(s).replace(/\s+/g, '');
const size = (s: string) => [...squeeze(s)].length;
const DO = 4;

/** 去掉两头的引号和标点、压掉空白后的引文；不到 min 个字（默认 4）返回 null。 */
export function askedQuote(asked: string, min = DO): string | null {
  const quote = squeeze(trim(asked));
  return [...quote].length >= min ? quote : null;
}

type Clause = { from: number; to: number; text: string; asks: boolean };
function clausesOf(text: string): Clause[] {
  const out: Clause[] = [];
  const add = (from: number, to: number, end: string) => {
    const clause = trim(text.slice(from, to));
    if (clause) out.push({ from, to, text: clause, asks: end === '?' || asks(clause) });
  };
  let from = 0;
  for (const m of text.matchAll(new RegExp(CLAUSE_BREAK, 'giu'))) { add(from, m.index, m[0]); from = m.index + m[0].length; }
  add(from, text.length, '');
  return out;
}

const DROPPED = /撤回|收回|作罢|不算数|算了(?![一算下几多])/u;
// 「先别」「等一下别动」：没说别做什么，就是刚才说的那件。
const HOLD = /^(?:那|就|还是|等一?下|等等|稍等|先|你|都|暂时|这个|那个|刚才|的|它)*(?:别|不要?|不用|不行|停|打住|取消)(?:了|吧|啦|动|弄|做|搞|收|下|掉|这个|那个|它)*$/u;
const drops = (clause: string) => DROPPED.test(clause) || HOLD.test(squeeze(clause));

/** 这一小句是不是收回了引文说的那件事；「先别改界面」这种说的是别的事，不算。 */
function retracts(clause: string, quote: string): boolean {
  if (drops(clause)) return true;
  const no = asks(clause) ? null : refusalAt(clause);
  if (!no) return false;
  const act = clause.slice(no.index + no[0].length).trim().replace(/^(?:先|再|急着|给我|帮我|把|它|这个|那个)+|(?:了|吧|啦|先|上去|出去|进来|进去|过去)+$/gu, '');
  const same = classifySteerText(quote);
  return act !== '' && (quote.includes(squeeze(act)) || classifySteerText(act).some((a) => same.includes(a)));
}

/** text 的 [from, to) 这一段是他在点头，不是在否定、在问，说完这条里也没收回。 */
function nods(text: string, from: number, to: number, quote: string, doing: boolean): boolean {
  const clauses = clausesOf(text);
  const covered = clauses.filter((c) => c.from < to && c.to > from);
  const [first, last] = [covered[0], covered.at(-1)];
  if (!first || !last) return false;
  if (refusalAt(text.slice(first.from, from)) || covered.some((c) => c.asks) || HOLD.test(squeeze(trim(text.slice(to, last.to))))) return false;
  const after = clauses.slice(clauses.indexOf(last) + 1);
  // 「推送到 main，可以吗？」
  if (after[0]?.asks && size(after[0].text) <= DO) return false;
  if (doing) {
    // 引文整句照抄了「先不要推送」：里面得另有一小句是在叫元去做。
    const parts = covered.map((c) => trim(text.slice(Math.max(c.from, from), Math.min(c.to, to))));
    const no = parts.map((p) => refusalAt(p) !== null || drops(p));
    if (no.some(Boolean) && !parts.some((p, i) => !no[i] && size(p) >= DO)) return false;
  }
  return stops(quote) || !after.some((c) => retracts(c.text, quote));
}

// 引文本身就是在叫停（取消清单时引的「先不做了」），后面再说一遍「算了」不是收回。
const stops = (quote: string) => refusalAt(quote) !== null || drops(quote) || /取消|停/u.test(quote);

type Said = { body: string; turn_id: string | null };
function saidIn(ledger: Ledger, turnId: string): Said[] {
  const episode = turnEpisode(ledger, turnId);
  return ledger.db.prepare("SELECT body,turn_id FROM inbound WHERE source='chat' AND (turn_id=? OR (? IS NOT NULL AND episode_id=?)) ORDER BY rowid")
    .all(turnId, episode, episode) as Said[];
}
const standing = (later: Said[], quote: string) => stops(quote) || !later.some((r) => clausesOf(fold(r.body)).some((c) => retracts(c.text, quote)));

/** 他这一轮整句就是这几个字（元问「要不要合进来」，他回「合」）。整句相等，再短也不会认错。 */
export function ownerSaidJust(ledger: Ledger, turnId: string, asked: string): boolean {
  const quote = squeeze(trim(asked));
  const rows = saidIn(ledger, turnId);
  return quote !== '' && rows.some((r, i) => {
    const text = fold(r.body);
    return r.turn_id === turnId && squeeze(trim(r.body)) === quote && nods(text, 0, text.length, quote, true) && standing(rows.slice(i + 1), quote);
  });
}

// 验收的点头常常就两三个字（「收下」「没问题」），取消引的是「先不做了」，min 放到 2，引文自己带否定词不算他在拒绝；推送、合并这类仍按 4。
export function ownerAsked(ledger: Ledger, turnId: string, asked: string, min = DO): boolean {
  const quote = askedQuote(asked, min);
  if (!quote) return false;
  const rows = saidIn(ledger, turnId);
  return rows.some((r, i) => {
    const text = fold(r.body);
    // 引文是压掉空白比的，换行又要当断句：记着压完的每个字在原句里的位置。
    const at = [...text.matchAll(/\S/g)].map((m) => m.index);
    const flat = at.map((k) => text[k]).join('');
    for (let k = flat.indexOf(quote); k >= 0; k = flat.indexOf(quote, k + 1)) {
      if (nods(text, at[k] as number, (at[k + quote.length - 1] as number) + 1, quote, min >= DO) && standing(rows.slice(i + 1), quote)) return true;
    }
    return false;
  });
}
