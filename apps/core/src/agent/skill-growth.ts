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
import { forgetsSoFar } from '../memory/forget.ts';
import { memoryJSON, memoryModelReady } from '../memory/llm.ts';
import { redact } from '../memory/redact.ts';
import { ROLES } from '../metrics/calls.ts';
import { CORRECTED, clip, correctionsAfter, ownerWords } from '../rsi/index.ts';
import { dataBlock } from './data.ts';
import { skillEvidence } from './skill-evidence.ts';
import { finishedWork, type Source } from './skill-sources.ts';
import { listSkills, ownSkillBody, proposeSchema, recentUses, retryUnreviewed, submitSkill } from './skills.ts';
import type { SkillDraft } from './skill-review.ts';

// 技能成长（B16）：活一做成就看能补进哪个技能、要不要新建；元学的技能先试用三次；夜里看试用结果和久不用的。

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
// 给模型看多少现有技能的正文；看不到正文的就不让它补。
const BODY_CHARS = 12_000;

export function syncSkillCandidatesPrompt(ledger: Ledger): void {
  syncPrompt(ledger, 'prompt:skill-candidates', readFileSync(new URL('../../prompts/skill-candidates.md', import.meta.url), 'utf8'));
}

/** 试用从最近一次上线（审查通过、主人批、撤回或换版）算起。 */
function trialStart(ledger: Ledger, name: string): string {
  return (ledger.db.prepare("SELECT MAX(at) AS at FROM skill_events WHERE name=? AND kind IN ('live','approved')").get(name) as { at: string | null }).at ?? '';
}

/** 攒够三次没被纠正的使用就转正。用完那件事被主人纠正、拒绝、改过的那次不算数，怎么改归夜里的 improve。 */
export function trialState(ledger: Ledger, name: string): SkillTrial {
  const uses = ledger.db.prepare(`SELECT turn_id, at FROM skill_events WHERE name=? AND kind='used' AND at>? ORDER BY at, rowid`)
    .all(name, trialStart(ledger, name)) as { turn_id: string | null; at: string }[];
  const clean = uses.filter((u) => !correctionsAfter(ledger, turnEpisode(ledger, u.turn_id), u.at).length).length;
  return { uses: Math.min(clean, TRIAL_USES), status: clean >= TRIAL_USES ? 'live' : 'trial' };
}

function trialsAndStale(ledger: Ledger, dataDir: string, now: Date): void {
  const at = now.toISOString();
  const saidSince = ledger.db.prepare('SELECT 1 FROM learned WHERE artifact=? AND kind=? AND at>=?');
  const own = listSkills(dataDir).filter((s) => !s.builtin);
  for (const s of own.filter((s) => s.author === 'yuan')) {
    const artifact = `skill:${s.name}`;
    const start = trialStart(ledger, s.name);
    if (trialState(ledger, s.name).status === 'live' && !saidSince.get(artifact, 'skill_trial_pass', start))
      learn(ledger, { kind: 'skill_trial_pass', artifact, line: `「${s.name}」用了三次没被纠正，转正了`, at });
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

/** 上次看到哪。failed 也算：做成就起草的那一趟没跑成，不每几分钟重来，留给夜里。 */
const seenUntil = (ledger: Ledger, failed: boolean) =>
  (ledger.db.prepare(`SELECT MAX(started_at) AS at FROM dream_runs WHERE job IN ('skills','draft') AND status IN ('ok','noop'${failed ? ",'failed'" : ''})`).get() as { at: string | null }).at ?? '';

/** 补得进去的：元自己学的，近期用得多的先给，正文合起来不超过上限。 */
function patchable(ctx: DreamContext): { name: string; body: string }[] {
  const uses = recentUses(ctx.ledger, ctx.now());
  let room = BODY_CHARS;
  return listSkills(ctx.dataDir).filter((s) => !s.builtin && s.author === 'yuan').sort((a, b) => (uses.get(b.name) ?? 0) - (uses.get(a.name) ?? 0)).flatMap((s) => {
    const body = (ownSkillBody(ctx.dataDir, s.name) as string).trim();
    if (body.length > room) return [];
    room -= body.length;
    return [{ name: s.name, body }];
  });
}

const answerSchema = z.object({ candidates: z.array(z.unknown()).default([]), verdicts: z.array(z.object({ id: z.string(), say: z.string() })).default([]) });

/** 从做成的活里找能存的做法：补进已有的，或者新建。没有新做成的活就不调模型。每件新做成的事回一句着落。 */
async function findCandidates(ctx: DreamContext, lastAt: string, now: Date): Promise<string[]> {
  const { ledger, dataDir } = ctx;
  const forgets = forgetsSoFar(ledger);
  const unlessForgot = () => { if (forgetsSoFar(ledger) !== forgets) throw new Error('等模型时有话被忘掉，这次归纳的不要'); };
  const sources = finishedWork(ledger, new Date(now.getTime() - SOURCE_MS), now);
  const fresh = sources.filter((e) => e.done_at > lastAt);
  if (!fresh.length) return [];

  const tickets = ledger.db.prepare(`SELECT t.id,t.goal,t.title,t.status,t.outcome,(SELECT body FROM inbound WHERE source='worker' AND ticket_id=t.id ORDER BY rowid DESC LIMIT 1) AS body
    FROM tickets t WHERE t.episode_id=? ORDER BY t.rowid`);
  const notesOf = ledger.db.prepare("SELECT DISTINCT n.value FROM inbound i, json_each(i.body,'$.notes') n WHERE i.source='worker' AND i.ticket_id=?").pluck();
  const title = (e: Source) => flat(redact(e.title).text);
  const section = (e: Source) => {
    const isNew = fresh.includes(e);
    return [
      `${e.id} | ${e.done_at} | ${title(e)}${isNew ? ' | 新' : ''}`,
      `主人说：${ownerWords(ledger, e.id, isNew ? NEW_OWNER_CHARS : OWNER_CHARS) || '（没有）'}`,
      ...(isNew ? [`做过的：${clip(skillEvidence(ledger, { episodes: [e.id] }).did, NEW_DID_CHARS) || '（没有）'}`] : []),
      ...(tickets.all(e.id) as { id: string; goal: string; title: string; status: string; outcome: string | null; body: string | null }[]).map((t) => {
        const goal = flat(redact(t.goal.split('\n').find((l) => l.trim()) ?? t.title).text);
        const notes = isNew ? notesOf.all(t.id) as string[] : [];
        return [`票：${goal}`, ...(t.body ? [clip(redact(resultDigest(t.body, { status: t.status, outcome: t.outcome, title: t.title })).text, DIGEST_CHARS)] : []),
          ...(notes.length ? [`工人自己说的，没核实：${notes.map((n) => flat(redact(n).text)).join('；')}`] : [])].join('\n');
      }),
    ].join('\n');
  };
  const all = listSkills(dataDir);
  const open = patchable(ctx);
  const prompt = [
    livePrompt(ledger, 'prompt:skill-candidates'),
    dataBlock('episodes', sources.map(section).join('\n\n')),
    dataBlock('skills', [all.map((s) => `${s.name}：${s.description}${open.some((o) => o.name === s.name) ? '（能补）' : ''}`).join('\n'), ...open.map((o) => `「${o.name}」现在的正文：\n${o.body}`)].join('\n\n')),
  ].join('\n\n');
  const { value: answer } = await memoryJSON({ ...ctx, prompt, parse: (v) => answerSchema.parse(v), record: { ledger, dataDir, role: ROLES.skillCandidates } });
  unlessForgot();

  const known = new Set(sources.map((e) => e.id));
  const landed = new Map<string, string[]>();
  // 放在这里拼：skills.ts 和这个文件互相引用，加载时 proposeSchema 还没有。
  const candidate = proposeSchema.extend({ name: proposeSchema.shape.name.optional(), into: z.string().trim().optional(), episodes: z.array(z.string()), why: z.string().default('') });
  // 一个候选写坏了只丢它自己。
  for (const raw of answer.candidates.slice(0, MAX_CANDIDATES)) {
    const c = candidate.safeParse(raw);
    if (!c.success) continue;
    const { into } = c.data;
    const name = into || c.data.name;
    if (!name) continue;
    const from = [...new Set(c.data.episodes)].filter((id) => known.has(id));
    const note = (what: string) => { for (const id of from) landed.set(id, [...landed.get(id) ?? [], what]); };
    const old = into ? all.find((s) => s.name === into && open.some((o) => o.name === into)) : undefined;
    if (into ? !old : all.some((s) => s.name === name)) { note(into ? `想补进「${name}」，这个补不了` : `想新建「${name}」，已经有同名的`); continue; }
    if (!from.length || (!old && from.length < 2 && !detour(ledger, from[0] as string))) { note(`想新建「${name}」，只顺当做过一次，没存`); continue; }
    const domain = c.data.domain || old?.domain; const kind = c.data.kind ?? old?.kind;
    const draft: SkillDraft = { name, description: c.data.description, body: c.data.body, ...(domain && { domain }), ...(kind === 'sop' && { kind }) };
    const bot = botOfEpisodes(ledger, from);
    // 存每一个都要再等一次审查。
    unlessForgot();
    const { state } = await submitSkill(ctx, { dataDir, evidence: skillEvidence(ledger, { episodes: from }), by: 'dream', ...(bot && { bot }) }, draft);
    note(`${old ? '补进' : '新建'}「${name}」${state === 'live' ? '' : '没成：去掉没来历的就不剩什么了'}`);
  }
  unlessForgot();
  // 真落地的以代码知道的为准，模型说的只用来解释为什么没存。
  return fresh.map((e) => `${title(e)}：${landed.get(e.id)?.join('；') ?? (flat(redact(answer.verdicts.find((v) => v.id === e.id)?.say ?? '').text).trim() || '没说')}`);
}

/** 活一做成就起草，不等收下、不等夜里。没有新做成的活、没配模型就什么都不做。 */
export async function draftSkills(ctx: DreamContext): Promise<void> {
  const lastAt = seenUntil(ctx.ledger, true);
  const at = ctx.now();
  if (!finishedWork(ctx.ledger, new Date(at.getTime() - SOURCE_MS), at).some((e) => e.done_at > lastAt) || !await memoryModelReady(ctx)) return;
  const save = (status: 'ok' | 'failed', lines: string[]) => saveRun(ctx.ledger, { job: 'draft', day: zonedTimestamp(at, ctx.config.timezone).slice(0, 10), startedAt: at.toISOString(), endedAt: ctx.now().toISOString(), result: { status, changes: 0, lines } });
  let lines: string[];
  try { lines = await findCandidates(ctx, lastAt, at); } catch (error) { save('failed', []); throw error; }
  save('ok', lines);
}

export const skillsJob: DreamJobFn = async (ctx) => {
  const { ledger } = ctx;
  // 看到此刻为止；下面重审要调模型，等它跑完再取时间，中间做成的会被下一趟再看一遍。
  const now = ctx.now();
  const before = (ledger.db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM learned').get() as { n: number }).n;
  trialsAndStale(ledger, ctx.dataDir, now);
  await retryUnreviewed(ctx, ctx.dataDir);
  const fates = await findCandidates(ctx, seenUntil(ledger, false), now);
  const lines = (ledger.db.prepare("SELECT line FROM learned WHERE id>? AND kind IN ('skill_live','skill_revised','skill_trial_pass','skill_archive') ORDER BY id").all(before) as { line: string }[]).map((r) => r.line);
  return { status: lines.length ? 'ok' : 'noop', changes: lines.length, lines: [...lines, ...fates] };
};
