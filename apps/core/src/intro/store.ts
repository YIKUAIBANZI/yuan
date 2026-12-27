// 读来的条目：进上下文那一段、主人认／划／改、看板上的样子。认了的走 Memory Writer 写成 confirmed，出处是他认的那一下。
import type { IntroItemView, IntroKind, IntroRef } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { zonedTimestamp } from '../memory/archive.ts';
import { estimateTokens } from '../memory/inject.ts';
import type { MemoryWriter } from '../memory/writer.ts';
import { BLOCK_BUDGET } from './material.ts';

export const GROUPS: { kind: IntroKind; title: string }[] = [
  { kind: 'who', title: '你是谁' }, { kind: 'doing', title: '你在做的事' }, { kind: 'how', title: '你怎么要求干活' }, { kind: 'people', title: '你常来往的' },
];
// 认了写到哪：怎么干活是偏好，其余是档案。
const HOME: Record<IntroKind, { file: string; section: string }> = {
  who: { file: 'profile.md', section: '身份' }, doing: { file: 'profile.md', section: '在做的项目' },
  people: { file: 'profile.md', section: '来往的人和服务' }, how: { file: 'preferences.md', section: '做事方式' },
};

type Row = { id: string; run_id: string; kind: IntroKind; text: string; refs: string; owner_said: number; status: string };
const ORDER = "CASE kind WHEN 'who' THEN 0 WHEN 'doing' THEN 1 WHEN 'how' THEN 2 ELSE 3 END, rowid";

export const liveItems = (ledger: Ledger): Row[] => ledger.db.prepare(`SELECT * FROM intro_items WHERE status='live' ORDER BY ${ORDER}`).all() as Row[];

/** L1 里「读来的，主人没确认过」那一段：一行一条带 id，元认划改时点名用；超预算的后几条不带。 */
export function introBlock(ledger: Ledger): string | null {
  const lines: string[] = [];
  for (const r of liveItems(ledger)) {
    const line = `- [${r.id}] ${r.text}`;
    if (estimateTokens([...lines, line].join('\n')) > BLOCK_BUDGET) break;
    lines.push(line);
  }
  return lines.length ? lines.join('\n') : null;
}

export function introViews(ledger: Ledger): IntroItemView[] {
  return liveItems(ledger).map((r) => ({ id: r.id, kind: r.kind, text: r.text, refs: JSON.parse(r.refs) as IntroRef[] }));
}

export type Settle = { ok: true } | { ok: false; text: string };
export const liveItem = (ledger: Ledger, id: string) => ledger.db.prepare("SELECT * FROM intro_items WHERE id=? AND status='live'").get(id) as Row | undefined;
const gone = (id: string): Settle => ({ ok: false, text: `没有还没认的这条：${id}` });

/** 认（text 不给）或改（给了就按他改的字）：写进档案或偏好，src 是他认的那一下。 */
export type ItemDeps = { ledger: Ledger; writer: MemoryWriter; timezone: string };
export function confirmItem(deps: ItemDeps, id: string, srcEventId: string, text?: string): Settle {
  const r = liveItem(deps.ledger, id);
  if (!r) return gone(id);
  // 记忆条目只能一行。
  const home = HOME[r.kind]; const final = (text ?? r.text).replace(/\s+/g, ' ').trim();
  const saved = deps.writer.editMemory(home.file, () => [{ type: 'add', text: final, section: home.section, status: 'confirmed', src: [srcEventId], at: zonedTimestamp(new Date(), deps.timezone).slice(0, 10) }],
    { by: 'yuan', message: 'intro', srcEventIds: [srcEventId], opId: `intro:${id}:${srcEventId}` });
  deps.ledger.db.prepare("UPDATE intro_items SET status='confirmed', text=?, memory_id=?, settled_at=? WHERE id=?").run(final, saved.itemIds[0] ?? null, new Date().toISOString(), id);
  return { ok: true };
}

export function strikeItem(ledger: Ledger, id: string): Settle {
  return ledger.db.prepare("UPDATE intro_items SET status='struck', settled_at=? WHERE id=? AND status='live'").run(new Date().toISOString(), id).changes ? { ok: true } : gone(id);
}

export const fixItem = (deps: ItemDeps, id: string, text: string, srcEventId: string): Settle => confirmItem(deps, id, srcEventId, text);
