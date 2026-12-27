import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { SkillTrial } from '@yuan/shared';
import { learn } from '../dream/learned.ts';
import { livePrompt, syncPrompt } from '../dream/prompts.ts';
import { saveRun } from '../dream/runs.ts';
import type { DreamContext, DreamJobFn } from '../dream/types.ts';
import { turnEpisode } from '../episodes/episodes.ts';
import type { Ledger } from '../ledger/db.ts';
import { resultDigest } from '../ledger/worker-results.ts';
import { zonedTimestamp } from '../memory/archive.ts';
import { memoryJSON, memoryModelReady } from '../memory/llm.ts';
import { redact } from '../memory/redact.ts';
import { ROLES } from '../metrics/calls.ts';
import { CORRECTED, clip, correctionsAfter, ownerWords } from '../rsi/index.ts';
import { dataBlock } from './data.ts';
import { skillEvidence } from './skill-evidence.ts';
import { listSkills, proposeSchema, retryUnreviewed, submitSkill } from './skills.ts';
import type { SkillDraft } from './skill-review.ts';

// 技能成长（B16）：活一收下就看能不能存成技能；元学的技能先试用三次；夜里看试用结果和久不用的。

const TRIAL_USES = 3;
const DAY = 86_400_000;
const STALE_MS = 90 * DAY;
const SOURCE_MS = 30 * DAY;
const OWNER_CHARS = 600;
const DIGEST_CHARS = 400;
// 新做完的给全过程，以前的只给个大概，好认出第二次。
const NEW_OWNER_CHARS = 2000;
const NEW_DID_CHARS = 4000;
const MAX_CANDIDATES = 2;

export function syncSkillCandidatesPrompt(ledger: Ledger): void {
  syncPrompt(ledger, 'prompt:skill-candidates', readFileSync(new URL('../../prompts/skill-candidates.md', import.meta.url), 'utf8'));
}

/** 试用从最近一次上线（审查通过、主人批、撤回或换版）算起。 */
function trialStart(ledger: Ledger, name: string): string {
  return (ledger.db.prepare("SELECT MAX(at) AS at FROM skill_events WHERE name=? AND kind IN ('live','approved')").get(name) as { at: string | null }).at ?? '';
}

/** 上线后的头三次使用；哪次用完那件事被主人纠正、拒绝、改过，就算这次被纠正。 */
export function trialState(ledger: Ledger, name: string): SkillTrial {
  const uses = ledger.db.prepare(`SELECT turn_id, at FROM skill_events WHERE name=? AND kind='used' AND at>? ORDER BY at, rowid LIMIT ${TRIAL_USES}`)
    .all(name, trialStart(ledger, name)) as { turn_id: string | null; at: string }[];
  const corrected = uses.filter((u) => correctionsAfter(ledger, turnEpisode(ledger, u.turn_id), u.at).length).length;
  return { uses: uses.length, corrected, status: corrected ? 'failed' : uses.length >= TRIAL_USES ? 'live' : 'trial' };
}

function trialsAndStale(ledger: Ledger, dataDir: string, now: Date): void {
  const at = now.toISOString();
  const saidSince = ledger.db.prepare('SELECT 1 FROM learned WHERE artifact=? AND kind=? AND at>=?');
  const proposedSince = ledger.db.prepare("SELECT 1 FROM learned WHERE artifact=? AND kind IN ('skill_archive','skill_revise') AND at>=?");
  const own = listSkills(dataDir).filter((s) => !s.builtin);
  for (const s of own.filter((s) => s.author === 'yuan')) {
    const artifact = `skill:${s.name}`;
    const start = trialStart(ledger, s.name);
    const { status } = trialState(ledger, s.name);
    if (status === 'live' && !saidSince.get(artifact, 'skill_trial_pass', start))
      learn(ledger, { kind: 'skill_trial_pass', artifact, line: `「${s.name}」试用三次没被纠正，转正了`, at });
    // 这次上线后提过一次就不再提：主人拒了就是要留着。
    if (status === 'failed' && !proposedSince.get(artifact, start))
      learn(ledger, { kind: 'skill_archive', artifact, line: `「${s.name}」试用时被你纠正过，要不要归档`, action: 'approve', at });
  }
  const cutoff = new Date(now.getTime() - STALE_MS).toISOString();
  const lastUsed = ledger.db.prepare("SELECT MAX(at) AS at FROM skill_events WHERE name=? AND kind='used'");
  const liveAt = ledger.db.prepare("SELECT created_at FROM versions WHERE artifact=? AND state='live'");
  for (const s of own) {
    const artifact = `skill:${s.name}`;
    const last = (lastUsed.get(s.name) as { at: string | null }).at ?? (liveAt.get(artifact) as { created_at: string } | undefined)?.created_at;
    if (!last || last >= cutoff || saidSince.get(artifact, 'skill_archive', cutoff)) continue;
    learn(ledger, { kind: 'skill_archive', artifact, line: `「${s.name}」90 天没用过，要不要归档`, action: 'approve', at });
  }
}

type Source = { id: string; title: string; closed_at: string };
const flat = (text: string) => text.replace(/\s*\n\s*/g, ' ');

/** 这件事走了弯路：有动作没成、主人纠正过、或中途补过话。这种只出现一次也值得存。 */
function detour(ledger: Ledger, episodeId: string): boolean {
  return skillEvidence(ledger, { episodes: [episodeId] }).did.includes('（败）')
    || ledger.db.prepare(`SELECT 1 FROM feedback WHERE episode_id=? AND signal IN (${CORRECTED.map(() => '?').join(',')})`).get(episodeId, ...CORRECTED) !== undefined
    || (ledger.db.prepare("SELECT COUNT(*) AS n FROM inbound WHERE episode_id=? AND source='chat'").get(episodeId) as { n: number }).n > 1;
}

/** 这几件事都是同一个 bot 做的就是它。 */
function botOfEpisodes(ledger: Ledger, episodes: string[]): string | undefined {
  const q = ledger.db.prepare(`SELECT bot_id AS id FROM tickets WHERE episode_id=@ep AND bot_id IS NOT NULL
    UNION SELECT COALESCE(c.bot_id,p.bot_id) FROM turns t JOIN conversations c ON c.id=t.conv LEFT JOIN conversations p ON p.id=c.parent_id WHERE t.episode_id=@ep AND COALESCE(c.bot_id,p.bot_id) IS NOT NULL`);
  const bots = episodes.map((ep) => (q.all({ ep }) as { id: string }[]).map((r) => r.id));
  const first = bots[0]?.[0];
  return bots.every((b) => b.length === 1 && b[0] === first) ? first : undefined;
}

/** 上次看到哪。failed 也算：收下就起草的那一趟没跑成，不每几分钟重来，留给夜里。 */
const seenUntil = (ledger: Ledger, failed: boolean) =>
  (ledger.db.prepare(`SELECT MAX(started_at) AS at FROM dream_runs WHERE job IN ('skills','draft') AND status IN ('ok','noop'${failed ? ",'failed'" : ''})`).get() as { at: string | null }).at ?? '';

const acceptedSince = (ledger: Ledger, at: string) => ledger.db.prepare("SELECT id,title,closed_at FROM episodes WHERE status='accepted' AND lane='work' AND closed_at>? ORDER BY closed_at").all(at) as Source[];

/** 从做成的活里找能存的做法：在两件以上的事里出现过，或者一件事走了弯路才做成。没有新收的活就不调模型。 */
async function findCandidates(ctx: DreamContext, lastAt: string): Promise<void> {
  const { ledger, dataDir } = ctx;
  const sources = acceptedSince(ledger, new Date(ctx.now().getTime() - SOURCE_MS).toISOString());
  if (!sources.some((e) => e.closed_at > lastAt)) return;

  const tickets = ledger.db.prepare(`SELECT t.goal,t.title,t.status,t.outcome,(SELECT body FROM inbound WHERE source='worker' AND ticket_id=t.id ORDER BY rowid DESC LIMIT 1) AS body
    FROM tickets t WHERE t.episode_id=? ORDER BY t.rowid`);
  const section = (e: Source) => {
    const fresh = e.closed_at > lastAt;
    return [
      `${e.id} | ${e.closed_at} | ${flat(redact(e.title).text)}${fresh ? ' | 新' : ''}`,
      `主人说：${ownerWords(ledger, e.id, fresh ? NEW_OWNER_CHARS : OWNER_CHARS) || '（没有）'}`,
      ...(fresh ? [`做过的：${clip(skillEvidence(ledger, { episodes: [e.id] }).did, NEW_DID_CHARS) || '（没有）'}`] : []),
      ...(tickets.all(e.id) as { goal: string; title: string; status: string; outcome: string | null; body: string | null }[]).map((t) => {
        const goal = flat(redact(t.goal.split('\n').find((l) => l.trim()) ?? t.title).text);
        return `票：${goal}${t.body ? `\n${clip(redact(resultDigest(t.body, { status: t.status, outcome: t.outcome, title: t.title })).text, DIGEST_CHARS)}` : ''}`;
      }),
    ].join('\n');
  };
  const all = listSkills(dataDir);
  const prompt = [
    livePrompt(ledger, 'prompt:skill-candidates'),
    dataBlock('episodes', sources.map(section).join('\n\n')),
    dataBlock('skills', all.map((s) => `${s.name}：${s.description}`).join('\n')),
  ].join('\n\n');
  const answer = await memoryJSON({ ...ctx, prompt, parse: (v) => z.object({ candidates: z.array(z.unknown()).default([]) }).parse(v), record: { ledger, dataDir, role: ROLES.skillCandidates } });

  // 一个候选写坏了只丢它自己。
  const known = new Set(sources.map((e) => e.id));
  const candidate = proposeSchema.extend({ episodes: z.array(z.string()), why: z.string().default('') });
  for (const raw of answer.value.candidates.slice(0, MAX_CANDIDATES)) {
    const c = candidate.safeParse(raw);
    if (!c.success) continue;
    const from = [...new Set(c.data.episodes)].filter((id) => known.has(id));
    if (from.length < 2 && !(from[0] && detour(ledger, from[0]))) continue;
    // 已经有的不在这里改：改技能只跟着主人的纠正走。
    if (all.some((s) => s.name === c.data.name)) continue;
    const draft: SkillDraft = { name: c.data.name, description: c.data.description, body: c.data.body, ...(c.data.domain && { domain: c.data.domain }), ...(c.data.kind === 'sop' && { kind: 'sop' as const }) };
    const bot = botOfEpisodes(ledger, from);
    await submitSkill(ctx, { dataDir, evidence: skillEvidence(ledger, { episodes: from }), by: 'dream', ...(bot && { bot }) }, draft);
  }
}

/** 活一收下就起草，不等到夜里。没有新收的活、没配模型就什么都不做。 */
export async function draftSkills(ctx: DreamContext): Promise<void> {
  const lastAt = seenUntil(ctx.ledger, true);
  if (!acceptedSince(ctx.ledger, lastAt).length || !await memoryModelReady(ctx)) return;
  const at = ctx.now();
  const save = (status: 'ok' | 'failed') => saveRun(ctx.ledger, { job: 'draft', day: zonedTimestamp(at, ctx.config.timezone).slice(0, 10), startedAt: at.toISOString(), endedAt: ctx.now().toISOString(), result: { status, changes: 0, lines: [] } });
  try { await findCandidates(ctx, lastAt); } catch (error) { save('failed'); throw error; }
  save('ok');
}

export const skillsJob: DreamJobFn = async (ctx) => {
  const { ledger } = ctx;
  const before = (ledger.db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM learned').get() as { n: number }).n;
  trialsAndStale(ledger, ctx.dataDir, ctx.now());
  await retryUnreviewed(ctx, ctx.dataDir);
  await findCandidates(ctx, seenUntil(ledger, false));
  const lines = (ledger.db.prepare("SELECT line FROM learned WHERE id>? AND kind IN ('skill_live','skill_revised','skill_trial_pass','skill_archive') ORDER BY id").all(before) as { line: string }[]).map((r) => r.line);
  return { status: lines.length ? 'ok' : 'noop', changes: lines.length, lines };
};
