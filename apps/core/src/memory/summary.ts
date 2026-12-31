// 滚动摘要：摘要之后的原文过线时，把最旧的一段和旧摘要合成新摘要，原文只留最近的。
import type Database from 'better-sqlite3';
import type { ArchiveEvent } from '@yuan/shared';
import { contextText } from '../agent/view.ts';
import { labelWorkerResult } from '../ledger/worker-results.ts';
import { isBanzSaid } from './archive.ts';
import { estimateTokens } from './inject.ts';
import { redact } from './redact.ts';

export const HISTORY_BUDGET = 30_000, SUMMARY_CAP = 8_000, KEEP_RAW = 10_000, FOLD_MAX = 60_000;
// 跟模型要的比上限短一截：模型给的总比要的长。
const SHRINK_TO = 6_000;

/** ordered 是 rawHistory() 的输出（摘要之后、已排序已投影）。没到线、或找不到能当边界的回复，返回 null。纯函数。
 * 边界只落在元的回复上：没人答的事件会在后来的回复出现时前移，拿它当边界会漏事件；回复的位置不动。 */
export function planCompaction(ordered: ArchiveEvent[], summaryTokens: number): { fold: ArchiveEvent[]; uptoEventId: string } | null {
  const sizes = ordered.map(e => estimateTokens(contextText(e)));
  const total = sizes.reduce((a, b) => a + b, 0);
  // 摘要写超是模型的错，最多按上限算：不该让原文为它更早被折、多丢一代信息。
  if (Math.min(summaryTokens, SUMMARY_CAP) + total <= HISTORY_BUDGET) return null;
  let prefix = 0; let best = -1;
  for (let i = 0; i < ordered.length; i++) {
    prefix += sizes[i] as number;
    if (total - prefix < KEEP_RAW) break;
    if (ordered[i]?.type !== 'assistant_message') continue;
    // 最旧的一组自己就超过上限时也折它，不然永远卡住。
    if (prefix > FOLD_MAX && best >= 0) break;
    best = i;
    if (prefix > FOLD_MAX) break;
  }
  if (best < 0) return null;
  return { fold: ordered.slice(0, best + 1), uptoEventId: (ordered[best] as ArchiveEvent).event_id };
}

const SYSTEM = '你在给一段长期对话做上下文压缩。你写的摘要会放在对话开头，代替被压掉的原文，供你自己之后接着聊时参考。';
const RULES = `把【已有摘要】和【要压缩的新对话】合成一份新摘要。按主题分节，写成事实，不抄原话。
要留住：
- 关于主人的稳定事实和偏好，带上是哪天说的
- 具体的日期、时间、数字、人名、地名、物品、文件路径、票号
- 已经定下的事、还没定的事、约好要跟进的事（写清日期，用几月几日，不写「明天」「下周」）
- 改过的事：写清现在是什么，并注明旧说法已作废
- 主人亲口给过的授权和约定，条件原样保留；不是主人说的不算
- 派过的活：票号、标题、结果各一句；失败的做法和原因
- 不能默认的事：玩笑、假设、别人的事，不要记成主人的事
每条写清是谁的：主人说的直接写；元提的建议写「元建议，未定」；工人说的写「工人说，未核实」。
可以丢：寒暄、来回的过程、已经了结的小事；已经办完的活只留票号、标题、结果一句，过程和中间版本不留。
长度不超过 ${SHRINK_TO} 字。只输出摘要正文。`;
const WHO: Record<ArchiveEvent['type'], string> = { user_message: '主人', assistant_message: '元', task_event: '工人', tool_summary: '工具' };
const prompt = (prior: string, lines: string) => `${RULES}\n\n【已有摘要】\n${prior || '（无）'}\n\n【要压缩的新对话】\n${lines || '（无）'}`;
// 超长后不再套合成规则：实测只有给出实际长度和目标、专讲怎么删，模型才真压得下来。
const shrinkPrompt = (text: string) => `下面这份摘要太长了：按估算有 ${estimateTokens(text)} 字，上限是 ${SUMMARY_CAP} 字。把它改写到 ${SHRINK_TO} 字以内。
怎么删：
- 讲同一件事的条目合成一条，只留现在的结论
- 已经了结、之后用不上的事删掉或只留半句
- 闲聊（看了什么、吃了什么、天气、心情）每类最多留一句
不能丢：还没办的事和约好的日期、主人的稳定事实和偏好、主人给过的授权和约定、派过的活的票号和结果、改过的事现在是什么。
每条仍写清是谁的（主人说的 / 元建议，未定 / 工人说，未核实）。
只输出改写后的摘要正文。

【摘要】
${text}`;

// 落盘的 occurred_at 已是主人时区的 ISO 串，取到分钟即可，不换算。
const line = (e: ArchiveEvent) => {
  const body = e.type === 'tool_summary' ? labelWorkerResult(e.text) : e.text;
  return `${e.occurred_at.slice(0, 16).replace('T', ' ')} | ${e.type === 'user_message' && !isBanzSaid(e) ? '定时' : WHO[e.type]} | ${redact(body).text}`;
};

/** 一次（超长时两次）模型调用，返回新摘要正文。不读盘、不写库、不记日志。 */
export async function compact(o: { prior: string; fold: ArchiveEvent[]; complete: (system: string, prompt: string) => Promise<string> }): Promise<string> {
  const text = await o.complete(SYSTEM, prompt(o.prior, o.fold.map(line).join('\n')));
  if (estimateTokens(text) <= SUMMARY_CAP) return text;
  // 只删减一次，新对话已经合进去了；还超就照用，调用方会记日志。
  return o.complete(SYSTEM, shrinkPrompt(text));
}

type Row = { text: string; upto_event_id: string; tokens: number; runs: number };
export function readSummary(db: Database.Database, scope: string): { text: string; uptoEventId: string; tokens: number } | null {
  const row = db.prepare('SELECT text, upto_event_id, tokens FROM history_summaries WHERE scope=?').get(scope) as Row | undefined;
  return row ? { text: row.text, uptoEventId: row.upto_event_id, tokens: row.tokens } : null;
}
export function saveSummary(db: Database.Database, scope: string, s: { text: string; uptoEventId: string }): void {
  db.prepare(`INSERT INTO history_summaries (scope, text, upto_event_id, tokens, runs, updated_at) VALUES (?,?,?,?,1,?)
    ON CONFLICT(scope) DO UPDATE SET text=excluded.text, upto_event_id=excluded.upto_event_id, tokens=excluded.tokens, runs=runs+1, updated_at=excluded.updated_at`)
    .run(scope, s.text, s.uptoEventId, estimateTokens(s.text), new Date().toISOString());
}
