import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Ledger } from '../ledger/db.ts';
import { dataBlock } from '../agent/data.ts';
import { lastSeen, saveProgress } from '../dream/runs.ts';
import type { DreamJobFn } from '../dream/types.ts';
import { signal } from '../feedback/index.ts';
import { readArchiveLines, zonedTimestamp, type ReadableArchiveLine as ArchiveLine } from '../memory/archive.ts';
import { eventLanes, ownerTalk } from '../memory/consolidate.ts';
import { forgetsSoFar } from '../memory/forget.ts';
import { memoryJSON } from '../memory/llm.ts';
import { redact } from '../memory/redact.ts';
import { ROLES } from '../metrics/calls.ts';
import { livePrompt, syncPrompt } from '../dream/prompts.ts';
import { evaluateTaste, insertTaste, listTaste, recordTaste, type TasteEvidence } from './store.ts';

// 夜里的品味归纳（B17 taste）：看上次之后主人说的话和做的动作，一批一次模型调用，归纳成口味候选或给已有口味加证据、反例。

const WINDOW = 300;
const SIGNALS = ['edit', 'reject', 'praise', 'reopen', 'cancel'] as const;
const STATUS_LABEL = { candidate: '观察中', active: '生效', retired: '主人否决过' } as const;

export function syncTastePrompt(ledger: Ledger): void {
  syncPrompt(ledger, 'prompt:taste', readFileSync(new URL('../../prompts/taste.md', import.meta.url), 'utf8'));
}

const ref = z.object({ ref: z.string(), kind: z.enum(['correct', 'praise', 'restate']).nullish(), quote: z.string().default('') });
type Ref = z.infer<typeof ref>;
const answerSchema = z.object({ reactions: z.array(ref).default([]), rules: z.array(z.object({
  id: z.string().nullish(), domain: z.enum(['communication', 'work']), rule: z.string().min(1),
  support: z.array(ref).default([]), against: z.array(ref).default([]),
})).default([]) });

type SignalRow = { id: number; episode_id: string | null; target_kind: string; target_id: string; signal: string; detail: string | null; at: string };

// 一行一句：模型按行对 event_id，换行会把一句拆坏。
const flat = (text: string) => redact(text).text.replace(/\s*\n\s*/g, ' ');
const head = (text: string, n: number) => [...text].slice(0, n).join('');

/** 信号对着的东西，一句话：票标题、文件路径、那句回复的开头。 */
function subject(ledger: Ledger, s: SignalRow, replies: Map<string, string>): string {
  const one = (sql: string) => (ledger.db.prepare(sql).get(s.target_id) as { t: string } | undefined)?.t;
  if (s.target_kind === 'result') return one('SELECT title AS t FROM tickets WHERE id=?') ?? one('SELECT path AS t FROM agent_files WHERE id=?') ?? s.target_id;
  if (s.target_kind === 'ticket') return one('SELECT title AS t FROM tickets WHERE id=?') ?? s.target_id;
  if (s.target_kind === 'wait') return one('SELECT title AS t FROM waits WHERE id=?') ?? s.target_id;
  if (s.target_kind === 'reply') return head(flat(replies.get(s.target_id) ?? ''), 40) || s.target_id;
  return s.target_id;
}

// 动作当证据时看板上要读得出主人做了什么；对象常是元自己的话，单列出来会像主人说的。
function actionQuote(s: SignalRow, subject: string): string {
  const button = s.detail === 'button';
  const verb = { edit: '改了', reject: button ? '点了 👎' : '拒了', praise: button ? '点了 👍' : '夸了', reopen: '让接着做', cancel: '取消了' }[s.signal] ?? s.signal;
  return `${verb}「${subject}」${s.detail && !button ? `：${s.detail}` : ''}`;
}

export const tasteJob: DreamJobFn = async (ctx) => {
  const { ledger, dataDir, config } = ctx;
  const startedAt = ctx.now().toISOString();
  const forgets = forgetsSoFar(ledger);
  const last = lastSeen(ledger, 'taste');
  const from = last?.to_seq ?? 0;
  const lines = readArchiveLines(dataDir, config.agent.device_id);
  const fresh = lines.filter((e) => e.device_seq > from);
  const toSeq = fresh.at(-1)?.device_seq ?? from;
  const window = fresh.filter(ownerTalk);
  const signals = (ledger.db.prepare(`SELECT id,episode_id,target_kind,target_id,signal,detail,at FROM feedback
    WHERE signal IN (${SIGNALS.map(() => '?').join(',')}) AND at > ? ORDER BY id DESC LIMIT ${WINDOW}`)
    .all(...SIGNALS, last?.started_at ?? '') as SignalRow[]).reverse();
  if (!window.some((e) => e.type === 'user_message') && !signals.length) return { status: 'noop', changes: 0, lines: [], toSeq };

  const replies = new Map<string, string>();
  for (const e of lines) if (e.type === 'assistant_message') replies.set(e.turn_id, e.text);
  const subjects = new Map(signals.map((s) => [s.id, subject(ledger, s, replies)]));
  const lanes = eventLanes(ledger, window);
  const prefsPath = join(dataDir, 'memory', 'preferences.md');
  const episodeOf = ledger.db.prepare('SELECT episode_id FROM inbound WHERE id=?');
  const recorded = ledger.db.prepare("SELECT id FROM feedback WHERE target_kind='reply' AND target_id=? AND signal=?");
  const before = (ledger.db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM learned').get() as { n: number }).n;
  const touched = new Set<string>();

  // 攒得多就分几批，当晚看完：看到哪只有一个数，跳过去的以后再也轮不到。动作不多，都跟第一批走。
  for (let start = 0; start === 0 || start < window.length; start += WINDOW) {
    const batch = window.slice(start, start + WINDOW);
    const acts = start === 0 ? signals : [];
    const final = start + WINDOW >= window.length;
    const tastes = listTaste(ledger);
    const prompt = [
      livePrompt(ledger, 'prompt:taste'),
      dataBlock('archive', batch.map((e) => `${e.event_id} | ${e.occurred_at} | ${e.actor} | ${lanes.get(e.event_id) ?? 'chat'} | ${flat(e.text)}`).join('\n')),
      dataBlock('signals', acts.map((s) => `sig:${s.id} | ${s.at} | ${s.signal} | ${flat(subjects.get(s.id) ?? '')} | ${s.detail ?? ''}`).join('\n')),
      dataBlock('taste', tastes.map((r) => `${r.id} | ${r.domain} | ${STATUS_LABEL[r.status]} | ${r.rule}`).join('\n')),
      dataBlock('preferences', existsSync(prefsPath) ? redact(readFileSync(prefsPath, 'utf8')).text : ''),
    ].join('\n\n');
    const answer = await memoryJSON({ ...ctx, prompt, parse: (v) => answerSchema.parse(v), record: { ledger, dataDir, role: ROLES.taste } });
    // 记成没做成，不挪进度：下次从同一处用擦过的流水重新归纳。
    if (forgetsSoFar(ledger) !== forgets) return { status: 'failed', changes: 0, lines: [] };

    // 来历只认这次给出去的：主人在这一批里说的话，或这次列出的信号。外部内容和元自己的话进不来。
    const said = new Map(batch.filter((e): e is Extract<ArchiveLine, { type: 'user_message' }> => e.type === 'user_message').map((e) => [e.event_id, e]));
    const sigs = new Map(acts.map((s) => [`sig:${s.id}`, s]));
    const resolve = (r: Ref): TasteEvidence | null => {
      const s = sigs.get(r.ref);
      if (s) return { episodeId: s.episode_id, signalId: s.id, quote: actionQuote(s, subjects.get(s.id) ?? ''), at: s.at, eventId: null };
      const e = said.get(r.ref);
      if (!e) return null;
      const shown = flat(e.text);
      const quote = r.quote && shown.includes(r.quote) ? r.quote : head(shown, 80);
      const kind = r.kind ?? 'correct';
      const episodeId = (episodeOf.get(e.event_id) as { episode_id: string | null } | undefined)?.episode_id ?? null;
      const at = new Date(e.occurred_at).toISOString();
      const signalId = (recorded.get(e.event_id, kind) as { id: number } | undefined)?.id
        ?? signal(ledger, { episodeId, targetKind: 'reply', targetId: e.event_id, signal: kind, detail: quote, at });
      return { episodeId, signalId, quote, at, eventId: e.event_id };
    };
    const valid = (refs: Ref[]) => refs.map(resolve).filter((e): e is TasteEvidence => e !== null);
    const now = ctx.now();
    const known = new Set(tastes.filter((r) => r.status !== 'retired').map((r) => r.id));
    ledger.db.transaction(() => {
      // 没归纳成口味的纠正和夸也记成信号：技能试用和改进提议靠它知道哪件事主人不满意。
      valid(answer.value.reactions);
      for (const r of answer.value.rules) {
        if (r.id) {
          if (!known.has(r.id)) continue;
          const counter = valid(r.against).map(({ episodeId, signalId, at }) => ({ episodeId, signalId, at }));
          const evidence = valid(r.support);
          recordTaste(ledger, r.id, { evidence, counter });
          if (counter.length || evidence.length) touched.add(r.id);
        } else {
          const evidence = valid(r.support);
          if (evidence.length) touched.add(insertTaste(ledger, { domain: r.domain, rule: r.rule, evidence }, now));
        }
      }
      // 都记完才定生不生效：一晚里正反都有时，只按最后的结果变一次。
      if (final) for (const r of listTaste(ledger)) evaluateTaste(ledger, r.id, now, config.timezone);
      saveProgress(ledger, { job: 'taste', day: zonedTimestamp(now, config.timezone).slice(0, 10), startedAt, toSeq: final ? toSeq : (batch.at(-1) as ArchiveLine).device_seq });
    })();
  }
  const learnedLines = (ledger.db.prepare("SELECT line FROM learned WHERE id > ? AND kind IN ('taste_active','taste_back') ORDER BY id").all(before) as { line: string }[]).map((l) => l.line);
  return { status: touched.size ? 'ok' : 'noop', changes: touched.size, lines: learnedLines, toSeq };
};
