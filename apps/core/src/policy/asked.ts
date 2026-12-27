import type { Ledger } from '../ledger/db.ts';
import { turnEpisode } from '../episodes/episodes.ts';

// 主人这次明说要推、要合、要发布时，元把他那句原话填进 asked；在这件事里主人亲口说过的话里找得到，才算他点了头。
// 只认聊天来的话：工人汇报、定时任务、网页内容都不是主人这次开口。
const EDGE = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu;
const squeeze = (s: string) => s.normalize('NFKC').replace(/\s+/g, '').toLowerCase();

/** 去掉两头的引号和标点、压掉空白后的引文；不到 min 个字（默认 4）返回 null。 */
export function askedQuote(asked: string, min = 4): string | null {
  const quote = squeeze(asked.replace(EDGE, ''));
  return [...quote].length >= min ? quote : null;
}

/** 他这一轮整句就是这几个字（元问「要不要合进来」，他回「合」）。整句相等，再短也不会认错。 */
export function ownerSaidJust(ledger: Ledger, turnId: string, asked: string): boolean {
  const quote = squeeze(asked.replace(EDGE, ''));
  const rows = ledger.db.prepare("SELECT body FROM inbound WHERE source='chat' AND turn_id=?").all(turnId) as { body: string }[];
  return quote !== '' && rows.some((r) => squeeze(r.body.replace(EDGE, '')) === quote);
}

// 验收的点头常常就两三个字（「收下」「没问题」），min 放到 2；推送、合并这类仍按 4。
export function ownerAsked(ledger: Ledger, turnId: string, asked: string, min = 4): boolean {
  const quote = askedQuote(asked, min);
  if (!quote) return false;
  const episode = turnEpisode(ledger, turnId);
  const rows = ledger.db.prepare("SELECT body FROM inbound WHERE source='chat' AND (turn_id=? OR (? IS NOT NULL AND episode_id=?))")
    .all(turnId, episode, episode) as { body: string }[];
  return rows.some((r) => squeeze(r.body).includes(quote));
}
