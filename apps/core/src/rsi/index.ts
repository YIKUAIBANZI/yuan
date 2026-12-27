import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { dataBlock } from '../agent/data.ts';
import { skillEvidence } from '../agent/skill-evidence.ts';
import { reviewSkill } from '../agent/skill-review.ts';
import { FRONT, listSkills } from '../agent/skills.ts';
import { learn } from '../dream/learned.ts';
import { livePrompt, syncPrompt } from '../dream/prompts.ts';
import { lastRun } from '../dream/runs.ts';
import type { DreamContext, DreamJobFn } from '../dream/types.ts';
import { turnEpisode } from '../episodes/episodes.ts';
import type { Ledger } from '../ledger/db.ts';
import { memoryJSON } from '../memory/llm.ts';
import { redact } from '../memory/redact.ts';
import { ROLES } from '../metrics/calls.ts';
import { propose } from '../versions/index.ts';
import { applySkillVersion } from '../versions/rollback.ts';

// 照主人的纠正改技能（B18 的最小版）：元学的直接改、能撤；主人写的只提议，他批了才换上。
// 当场的纠正元自己在那一轮就改了，这里补它没改的：点了 👎、重开、改了文件、把要求又说一遍。

export function syncImprovePrompt(ledger: Ledger): void {
  syncPrompt(ledger, 'prompt:improve', readFileSync(new URL('../../prompts/improve.md', import.meta.url), 'utf8'));
}

/** 主人对一件事不满意的信号。 */
export const CORRECTED = ['reject', 'correct', 'restate', 'reopen', 'edit'] as const;

export function correctionsAfter(ledger: Ledger, episodeId: string | null, at: string): { signal: string; detail: string | null }[] {
  if (!episodeId) return [];
  return ledger.db.prepare(`SELECT signal, detail FROM feedback WHERE episode_id=? AND at>? AND signal IN (${CORRECTED.map(() => '?').join(',')}) ORDER BY id`)
    .all(episodeId, at, ...CORRECTED) as { signal: string; detail: string | null }[];
}

export const clip = (text: string, n: number) => [...text].slice(0, n).join('');

/** 主人在这件事里说的话，一句一行、标上先后：后面的多半是在纠正前面。去掉凭据，截到 n 字。给了 after 就只要那之后的。 */
export function ownerWords(ledger: Ledger, episodeId: string, n: number, after = ''): string {
  const rows = ledger.db.prepare("SELECT body FROM inbound WHERE episode_id=? AND source='chat' AND created_at>? ORDER BY rowid").all(episodeId, after) as { body: string }[];
  return clip(redact(rows.map((r, i) => rows.length > 1 ? `\n第 ${i + 1} 句：${r.body}` : r.body).join('')).text, n);
}

export type Target = { name: string; mine: boolean; path: string; cases: { episode: string; at: string }[] };

const OWNER_CHARS = 2000;
const MAX_PER_NIGHT = 3;

/** 现在这一版上线后用过、用完主人不满意的技能，各带那几件事里第一次出问题的那次使用。只看 since 之后的不满意：看过没改的不再看。用完之后他一句话没说的（只点了 👎）不算：不知道哪里不对，改就是猜。 */
export function findTargets(ledger: Ledger, dataDir: string, since: string): Target[] {
  const liveAt = ledger.db.prepare("SELECT created_at FROM versions WHERE artifact=? AND state='live'");
  const usesOf = ledger.db.prepare("SELECT turn_id, at FROM skill_events WHERE name=? AND kind='used' AND at>? ORDER BY at, rowid");
  return listSkills(dataDir).filter((s) => !s.builtin).flatMap((s) => {
    const from = (liveAt.get(`skill:${s.name}`) as { created_at: string } | undefined)?.created_at;
    const bad = new Map<string, string>();
    for (const u of from === undefined ? [] : usesOf.all(s.name, from) as { turn_id: string | null; at: string }[]) {
      const ep = turnEpisode(ledger, u.turn_id);
      if (ep && !bad.has(ep) && correctionsAfter(ledger, ep, u.at > since ? u.at : since).length && ownerWords(ledger, ep, 1, u.at)) bad.set(ep, u.at);
    }
    return bad.size ? [{ name: s.name, mine: s.author === 'yuan', path: s.path, cases: [...bad].map(([episode, at]) => ({ episode, at })) }] : [];
  });
}

async function improve(ctx: DreamContext, target: Target): Promise<string | undefined> {
  const { ledger, dataDir } = ctx;
  const artifact = `skill:${target.name}` as const;
  const current = readFileSync(join(target.path, 'SKILL.md'), 'utf8');
  const cases = target.cases.map(({ episode, at }) => {
    const signals = correctionsAfter(ledger, episode, at).map((f) => `${f.signal}${f.detail ? `：${redact(f.detail).text}` : ''}`);
    return [episode, `主人在这件事里说的：${ownerWords(ledger, episode, OWNER_CHARS)}`, `其中照技能做完之后说的：${ownerWords(ledger, episode, OWNER_CHARS, at)}`, `信号：${signals.join('；')}`].join('\n');
  });
  const prompt = [livePrompt(ledger, 'prompt:improve'), dataBlock('skill', current), dataBlock('cases', cases.join('\n\n'))].join('\n\n');
  const schema = z.union([z.object({ skip: z.literal(true) }), z.object({ diagnosis: z.string().trim().min(1), body: z.string().trim().min(1).max(6000) })]);
  const { value } = await memoryJSON({ ...ctx, prompt, parse: (v) => schema.parse(v), record: { ledger, dataDir, role: ROLES.improve } });
  if ('skip' in value) return undefined;

  const front = FRONT.exec(current)?.[0] ?? '';
  const reviewed = await reviewSkill(ctx, value.body, skillEvidence(ledger, { episodes: target.cases.map((c) => c.episode) }), current.slice(front.length));
  const body = `${front}${front && !front.endsWith('\n') ? '\n' : ''}${reviewed.body.trimEnd()}\n`;
  if (!reviewed.ok || body.trimEnd() === current.trimEnd()) return undefined;
  const diagnosis = clip(value.diagnosis.replace(/\s*\n\s*/g, ' '), 120);
  const version = propose(ledger, { artifact, body, author: 'rsi', reason: diagnosis });
  if (target.mine) applySkillVersion(ledger, dataDir, target.name, version);
  const line = `${target.mine ? '改了' : '想改'}技能「${target.name}」：${diagnosis}`;
  learn(ledger, { kind: target.mine ? 'skill_revised' : 'skill_revise', artifact, version, line, action: target.mine ? 'undo' : 'approve', at: ctx.now().toISOString() });
  return line;
}

export const improveJob: DreamJobFn = async (ctx) => {
  const open = ctx.ledger.db.prepare("SELECT 1 FROM learned WHERE kind='skill_revise' AND artifact=? AND settled_at IS NULL");
  const targets = findTargets(ctx.ledger, ctx.dataDir, lastRun(ctx.ledger, 'improve')?.started_at ?? '').filter((t) => !open.get(`skill:${t.name}`));
  const lines: string[] = [];
  for (const target of targets.slice(0, MAX_PER_NIGHT)) {
    const line = await improve(ctx, target);
    if (line) lines.push(line);
  }
  return { status: lines.length ? 'ok' : 'noop', changes: lines.length, lines };
};
