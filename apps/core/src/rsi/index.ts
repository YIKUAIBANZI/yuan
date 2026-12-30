import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { dataBlock } from '../agent/data.ts';
import { skillEvidence } from '../agent/skill-evidence.ts';
import { reviewSkill } from '../agent/skill-review.ts';
import { FRONT, listSkills } from '../agent/skills.ts';
import { learn } from '../dream/learned.ts';
import { livePrompt, syncPrompt } from '../dream/prompts.ts';
import type { DreamContext, DreamJobFn } from '../dream/types.ts';
import { turnEpisode } from '../episodes/episodes.ts';
import type { Ledger } from '../ledger/db.ts';
import { forgetsSoFar } from '../memory/forget.ts';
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

/** 上一次看到哪。编号和时间有一样更新就算没看过：口味那一步补记的纠正，时间是他说话那一刻，会早于上次；跑着的时候改写的批注，编号可能和跑之前的一样。 */
export type Seen = { id: number; at: string };
const NOTHING_SEEN: Seen = { id: 0, at: '' };

export function correctionsAfter(ledger: Ledger, episodeId: string | null, at: string, seen = NOTHING_SEEN): { signal: string; detail: string | null }[] {
  if (!episodeId) return [];
  return ledger.db.prepare(`SELECT signal, detail FROM feedback WHERE episode_id=? AND at>? AND (id>? OR at>?) AND signal IN (${CORRECTED.map(() => '?').join(',')}) ORDER BY id`)
    .all(episodeId, at, seen.id, seen.at, ...CORRECTED) as { signal: string; detail: string | null }[];
}

export const clip = (text: string, n: number) => [...text].slice(0, n).join('');

/** 主人在这件事里说的话，一句一行、标上先后：后面的多半是在纠正前面。去掉凭据，截到 n 字。给了 after 就只要那之后的。 */
export function ownerWords(ledger: Ledger, episodeId: string, n: number, after = ''): string {
  const rows = ledger.db.prepare("SELECT body FROM inbound WHERE episode_id=? AND source='chat' AND created_at>? ORDER BY rowid").all(episodeId, after) as { body: string }[];
  return clip(redact(rows.map((r, i) => rows.length > 1 ? `\n第 ${i + 1} 句：${r.body}` : r.body).join('')).text, n);
}

/** correct 带的是主人的原话：活动日志里写的「哪里不对」，或口味那一步摘的那句。 */
const notesIn = (signals: { signal: string; detail: string | null }[]) => signals.flatMap((s) => s.signal === 'correct' && s.detail ? [redact(s.detail).text] : []);

export type Target = { name: string; mine: boolean; path: string; cases: { episode: string; at: string }[] };

const OWNER_CHARS = 2000;

/** 现在这一版上线后用过、用完主人不满意的技能，各带那几件事里第一次出问题的那次使用。只看上次之后的信号：看过没改的不再看。用完之后他一句话没说、也没写批注的（只点了 👎）不算：不知道哪里不对，改就是猜。 */
export function findTargets(ledger: Ledger, dataDir: string, seenOf: (name: string) => Seen = () => NOTHING_SEEN): Target[] {
  const liveAt = ledger.db.prepare("SELECT created_at FROM versions WHERE artifact=? AND state='live'");
  const usesOf = ledger.db.prepare("SELECT turn_id, at FROM skill_events WHERE name=? AND kind='used' AND at>? ORDER BY at, rowid");
  return listSkills(dataDir).filter((s) => !s.builtin).flatMap((s) => {
    const from = (liveAt.get(`skill:${s.name}`) as { created_at: string } | undefined)?.created_at;
    const bad = new Map<string, string>();
    const seen = seenOf(s.name);
    for (const u of from === undefined ? [] : usesOf.all(s.name, from) as { turn_id: string | null; at: string }[]) {
      const ep = turnEpisode(ledger, u.turn_id);
      const signals = correctionsAfter(ledger, ep, u.at, seen);
      if (ep && !bad.has(ep) && signals.length && (notesIn(signals).length || ownerWords(ledger, ep, 1, u.at))) bad.set(ep, u.at);
    }
    return bad.size ? [{ name: s.name, mine: s.author === 'yuan', path: s.path, cases: [...bad].map(([episode, at]) => ({ episode, at })) }] : [];
  });
}

async function improve(ctx: DreamContext, target: Target): Promise<string | undefined> {
  const { ledger, dataDir } = ctx;
  const artifact = `skill:${target.name}` as const;
  const forgets = forgetsSoFar(ledger);
  const current = readFileSync(join(target.path, 'SKILL.md'), 'utf8');
  const cases = target.cases.map(({ episode, at }) => {
    const rows = correctionsAfter(ledger, episode, at);
    const signals = rows.map((f) => `${f.signal}${f.detail ? `：${redact(f.detail).text}` : ''}`);
    const said = [ownerWords(ledger, episode, OWNER_CHARS, at), ...notesIn(rows)].filter(Boolean).join('\n');
    return [episode, `主人在这件事里说的：${ownerWords(ledger, episode, OWNER_CHARS)}`, `其中照技能做完之后说的：${said}`, `信号：${signals.join('；')}`].join('\n');
  });
  const prompt = [livePrompt(ledger, 'prompt:improve'), dataBlock('skill', current), dataBlock('cases', cases.join('\n\n'))].join('\n\n');
  const schema = z.union([z.object({ skip: z.literal(true) }), z.object({ diagnosis: z.string().trim().min(1), body: z.string().trim().min(1).max(6000) })]);
  const { value } = await memoryJSON({ ...ctx, prompt, parse: (v) => schema.parse(v), record: { ledger, dataDir, role: ROLES.improve } });
  if ('skip' in value) return undefined;

  const front = FRONT.exec(current)?.[0] ?? '';
  const evidence = skillEvidence(ledger, { episodes: target.cases.map((c) => c.episode) });
  const notes = target.cases.flatMap(({ episode, at }) => notesIn(correctionsAfter(ledger, episode, at)));
  const reviewed = await reviewSkill(ctx, value.body, { ...evidence, owner: [evidence.owner, ...notes].join('\n') }, current.slice(front.length));
  // 抛出去算这晚没做成，看到哪不往前挪，下一晚用擦过的材料重来。
  if (forgetsSoFar(ledger) !== forgets) throw new Error('等模型时有话被忘掉，这次的改法不要');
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
  const toSeq = (ctx.ledger.db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM feedback').get() as { n: number }).n;
  // 那晚挂着没了结的提议，这个技能就没看，不算看到那儿了：了结以后从它前一次接着看。
  const lastLooked = ctx.ledger.db.prepare(`SELECT to_seq AS id, started_at AS at FROM dream_runs r WHERE job='improve' AND status IN ('ok','noop') AND to_seq IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM learned l WHERE l.kind='skill_revise' AND l.artifact=? AND l.at<r.started_at AND (l.settled_at IS NULL OR l.settled_at>r.started_at))
    ORDER BY started_at DESC, rowid DESC LIMIT 1`);
  const targets = findTargets(ctx.ledger, ctx.dataDir, (name) => lastLooked.get(`skill:${name}`) as Seen | undefined ?? NOTHING_SEEN).filter((t) => !open.get(`skill:${t.name}`));
  const lines: string[] = [];
  for (const target of targets) {
    const line = await improve(ctx, target);
    if (line) lines.push(line);
  }
  return { status: lines.length ? 'ok' : 'noop', changes: lines.length, lines, toSeq };
};
