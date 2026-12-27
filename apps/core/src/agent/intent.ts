// Jev 不写字，只按预设的问题回选择和概率，不是聊天接口，pi-ai 接不了；所以这里直接 fetch 它的 HTTP 接口，是「模型调用只经 pi-ai」的唯一例外。
import { z } from 'zod';
import type { Config } from '../config.ts';
import type { Inbound, Ledger } from '../ledger/db.ts';
import { markWork } from '../episodes/episodes.ts';
import { logCall, logMemory } from '../log.ts';
import { ROLES } from '../metrics/calls.ts';
import { monthFull } from '../metrics/month.ts';
import { resolveKey, type RunSecurity } from '../secrets.ts';

export type IntentKind = 'chat' | 'ask' | 'task' | 'correction' | 'approval' | 'stop' | 'meta';
export interface IntentResult {
  kind: IntentKind;
  episode: { mode: 'new' } | { mode: 'continue' | 'correct'; id: string };
  needsInfo: boolean;
  risk: 'none' | 'external' | 'irreversible';
  confidence: number;
  cheapOk: number;
}
export interface EpisodeBrief { id: string; title: string; lastAt: string; tickets: string[] }
export type Lane = 'chat' | 'work';

/** task → work；chat、ask、meta → chat；correction、approval、stop 沿用 episode 现在的道。 */
export function laneOf(kind: IntentKind, current: Lane | null): Lane {
  if (kind === 'task') return 'work';
  if (kind === 'chat' || kind === 'ask' || kind === 'meta') return 'chat';
  return current ?? 'chat';
}

// P0 旁路：主循环不等它，判得慢就当没判。
const TIMEOUT_MS = 3000;
const MAX_OPEN = 5;

const KINDS: Record<IntentKind, string> = {
  chat: '闲聊：打招呼、聊想法、说心情、随口分享，不需要元去查什么或动手做什么',
  ask: '提问：问一个元凭自己知道的就能直接回答的问题，不用上网查、不用读文件、不用派人干活',
  task: '交代一件事：要元去查资料、搜索、读网页、读写文件、跑命令、写代码或派工人去做',
  correction: '纠正：指出元刚才理解错了、说错了或做错了，或者改正元正在做的事的要求',
  approval: '批复：同意、批准或拒绝元刚提出的方案、请求或审批',
  stop: '叫停：让元停下、取消、别做了',
  meta: '关于元自己：问或改元的设置、记忆、技能、规则，或者问元怎么用',
};
const RISKS: Record<IntentResult['risk'], string> = {
  none: '没有对外影响：只是聊天、回答，或者只读不改',
  external: '会影响到外面：对外发消息、改别人看得到的东西、花钱，但做错了还能撤回',
  irreversible: '做了就撤不回：删除、覆盖、转账、正式发布这类',
};

function questions(open: EpisodeBrief[]) {
  const episodes: Record<string, string> = { new: '另起一件新的事，和下面开着的这些都无关' };
  for (const e of open) episodes[e.id] = `${e.title}${e.tickets.length ? `（任务：${e.tickets.join('、')}）` : ''}，最近一次动静在 ${e.lastAt}`;
  return {
    kind: { type: 'choice', instructions: '这是主人刚对他的助理「元」说的话。主人想要元做什么？', criteria: KINDS },
    risk: { type: 'choice', instructions: '照主人这句话去做，最坏会造成什么影响？', criteria: RISKS },
    episode: { type: 'choice', instructions: '主人这句话接着哪件还开着的事说，还是另起一件新的事？', criteria: episodes },
    needsInfo: { type: 'noul', instructions: '要办成主人说的这件事，是否还缺只有主人自己知道、元猜不出来的关键信息？',
      criteria: { true: '缺：不问主人就没法开工，或者很可能做错', false: '不缺：信息够了，或者不需要元做事' } },
    cheapOk: { type: 'noul', instructions: '一个便宜、反应快但推理能力一般的模型，能不能把这件事办好？',
      criteria: { true: '能：闲聊、查一个事实、照明确的步骤做', false: '不能：要多步推理、权衡取舍、写复杂代码或长文' } },
  };
}

const choice = <T extends string>(options: readonly [T, ...T[]]) => z.object({ type: z.literal('choice'), choice: z.enum(options), confidence: z.number().min(0).max(1) });
const noul = z.object({ type: z.literal('noul'), noul: z.number().min(0).max(1) });
const keys = <T extends string>(o: Record<T, string>) => Object.keys(o) as [T, ...T[]];
const responseSchema = (open: EpisodeBrief[]) => z.object({
  answers: z.object({
    kind: choice(keys(KINDS)), risk: choice(keys(RISKS)), episode: choice(['new', ...open.map((e) => e.id)]),
    needsInfo: noul, cheapOk: noul,
  }),
  usage: z.object({ input_tokens: z.number().int().min(0), output_tokens: z.number().int().min(0) }),
});

export type Jev = { model: string; baseUrl: string; key: string };

export async function classifyIntent(jev: Jev, batch: Inbound[], open: EpisodeBrief[], signal: AbortSignal):
  Promise<{ result: IntentResult; usage: { input: number; output: number } }> {
  const state = batch.filter((b) => b.source === 'chat').map((b) => b.body).join('\n');
  const res = await fetch(`${jev.baseUrl.replace(/\/$/, '')}/v1/systemone`, {
    method: 'POST', signal,
    headers: { authorization: `Bearer ${jev.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: jev.model, state, questions: questions(open) }),
  });
  if (!res.ok) throw new Error(`Jev ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const { answers: a, usage } = responseSchema(open).parse(await res.json());
  const kind = a.kind.choice;
  const episode: IntentResult['episode'] = a.episode.choice === 'new' ? { mode: 'new' } : { mode: kind === 'correction' ? 'correct' : 'continue', id: a.episode.choice };
  return {
    result: { kind, episode, needsInfo: a.needsInfo.noul >= 0.5, risk: a.risk.choice, confidence: a.kind.confidence, cheapOk: a.cheapOk.noul },
    usage: { input: usage.input_tokens, output: usage.output_tokens },
  };
}

/** 开着的、不是这一批新开的 episode，最近有动静的在前，最多五个。 */
export function openBriefs(ledger: Ledger, exclude: string | null): EpisodeBrief[] {
  const rows = ledger.db.prepare(`SELECT e.id, e.title, COALESCE((SELECT MAX(created_at) FROM inbound WHERE episode_id = e.id), e.opened_at) AS lastAt
    FROM episodes e WHERE e.status = 'open' AND e.id IS NOT ? ORDER BY lastAt DESC, e.rowid DESC LIMIT ?`).all(exclude, MAX_OPEN) as Omit<EpisodeBrief, 'tickets'>[];
  const tickets = ledger.db.prepare('SELECT title FROM tickets WHERE episode_id = ? ORDER BY rowid');
  return rows.map((r) => ({ ...r, tickets: (tickets.all(r.id) as { title: string }[]).map((t) => t.title) }));
}

export type IntentDeps = { ledger: Ledger; dataDir: string; config: Config; env: NodeJS.ProcessEnv; runSecurity?: RunSecurity; stopping: AbortSignal; now: () => Date };

/** 旁路：判一次，写 turns.intent；episode 是这一批新开的，就定它的 intent 和道（只升不降）。判不出来什么都不写，记一行日志。 */
export async function sideIntent(deps: IntentDeps, turn: { id: string; episodeId: string | null; batch: Inbound[] }): Promise<void> {
  const { ledger, dataDir, config } = deps;
  const selected = config.models.intent;
  if (!selected || monthFull(ledger, config, deps.now()) !== null) return;
  // 起跑那一刻的样子：主循环跑起来以后可能又开了票、改了道。
  const first = turn.episodeId === null ? undefined
    : (ledger.db.prepare('SELECT first_inbound FROM episodes WHERE id = ?').get(turn.episodeId) as { first_inbound: string } | undefined)?.first_inbound;
  const fresh = first !== undefined && turn.batch.some((b) => b.id === first);
  const open = openBriefs(ledger, fresh ? turn.episodeId : null);
  const key = await resolveKey(selected, deps);
  if (!key) { logMemory(dataDir, config.timezone, { type: 'intent_failed', turn_id: turn.id, error: '没有 Jev 的 key' }); return; }
  const started = Date.now();
  let out: Awaited<ReturnType<typeof classifyIntent>>;
  try {
    out = await classifyIntent({ model: selected.model, baseUrl: selected.base_url, key }, turn.batch, open, AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), deps.stopping]));
  } catch (error) {
    logMemory(dataDir, config.timezone, { type: 'intent_failed', turn_id: turn.id, ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const { result, usage } = out;
  logCall(ledger, dataDir, config.timezone, { turn_id: turn.id, episode_id: turn.episodeId, role: ROLES.intent, provider: 'jev', model: selected.model, attempt: 1,
    usage: { input: usage.input, cacheRead: 0, cacheWrite: 0, output: usage.output }, ttft_ms: null, duration_ms: Date.now() - started, stop_reason: 'stop' }, deps.now());
  ledger.db.transaction(() => {
    ledger.db.prepare('UPDATE turns SET intent = ? WHERE id = ?').run(JSON.stringify(result), turn.id);
    if (!fresh || turn.episodeId === null) return;
    ledger.db.prepare('UPDATE episodes SET intent = ? WHERE id = ?').run(result.kind, turn.episodeId);
    const current = (ledger.db.prepare('SELECT lane FROM episodes WHERE id = ?').get(turn.episodeId) as { lane: Lane }).lane;
    if (laneOf(result.kind, current) === 'work') markWork(ledger, turn.episodeId);
  })();
}
