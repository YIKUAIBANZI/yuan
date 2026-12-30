import { randomUUID } from 'node:crypto';
import type { TasteDomain, TasteView } from '@yuan/shared';
import { SYSTEM_TIMEZONE } from '../config.ts';
import type { Ledger } from '../ledger/db.ts';
import { learn } from '../dream/learned.ts';
import { signal } from '../feedback/index.ts';
import { estimateTokens } from '../memory/inject.ts';
import { localDate } from '../scheduler/timing.ts';
import { activate, live, propose, retire } from '../versions/index.ts';

// 品味（B15）：从主人的反应里归纳的口味。证据来自够多件不同的事就自动生效，出了反例退回观察，主人一键否决。

export const TASTE_NEED = 3;
const DOMAIN_TOKENS = 300;
const DOMAINS: readonly TasteDomain[] = ['communication', 'work'];
const DOMAIN_LABEL: Record<TasteDomain, string> = { communication: '沟通', work: '工作' };

export type TasteEvidence = { episodeId: string | null; signalId: number; quote: string; at: string; eventId: string | null };
export type TasteCounter = { episodeId: string | null; signalId: number; at: string };
export type TasteStatus = 'candidate' | 'active' | 'retired';
export type TasteRule = {
  id: string; domain: TasteDomain; rule: string; evidence: TasteEvidence[]; counter: TasteCounter[]; status: TasteStatus;
  created_at: string; activated_at: string | null; retired_at: string | null;
};

type Row = Omit<TasteRule, 'evidence' | 'counter'> & { evidence: string; counter: string };
const COLUMNS = 'id,domain,rule,evidence,counter,status,created_at,activated_at,retired_at';
const parse = (r: Row): TasteRule => ({ ...r, evidence: JSON.parse(r.evidence) as TasteEvidence[], counter: JSON.parse(r.counter) as TasteCounter[] });
const artifact = (id: string) => `taste:${id}` as const;

function get(ledger: Ledger, id: string): TasteRule | undefined {
  const row = ledger.db.prepare(`SELECT ${COLUMNS} FROM taste_rules WHERE id=?`).get(id) as Row | undefined;
  return row && parse(row);
}

function must(ledger: Ledger, id: string): TasteRule {
  const rule = get(ledger, id);
  if (!rule) throw new Error(`没有口味 ${id}`);
  return rule;
}

/** 最近一条反例之后的证据来自几件不同的事；没挂上 episode 的按主人时区的那天算一件。 */
function episodesSince(rule: TasteRule, timezone: string): number {
  const lastCounter = Math.max(-Infinity, ...rule.counter.map((c) => Date.parse(c.at)));
  const events = new Set(rule.evidence.filter((e) => Date.parse(e.at) > lastCounter)
    .map((e) => e.episodeId ?? `day:${localDate(new Date(e.at), timezone)}`));
  return events.size;
}

const merge = <T extends { signalId: number }>(old: T[], add: T[]): T[] => {
  const seen = new Set(old.map((e) => e.signalId));
  return [...old, ...add.filter((e) => !seen.has(e.signalId) && seen.add(e.signalId))];
};

/** 只记下来，生不生效由调用方记完再 evaluateTaste。 */
export function insertTaste(ledger: Ledger, r: { domain: TasteDomain; rule: string; evidence: TasteEvidence[] }, now: Date): string {
  // 短 id：模型要在下一次归纳里照抄它。
  const id = randomUUID().slice(0, 8);
  ledger.db.prepare("INSERT INTO taste_rules (id,domain,rule,evidence,counter,status,created_at) VALUES (?,?,?,?,'[]','candidate',?)")
    .run(id, r.domain, r.rule, JSON.stringify(merge([], r.evidence)), now.toISOString());
  return id;
}

/** 只记证据和反例，不动状态；否决过的不收。 */
export function recordTaste(ledger: Ledger, id: string, add: { evidence?: TasteEvidence[]; counter?: TasteCounter[] }): void {
  const rule = must(ledger, id);
  if (rule.status === 'retired') return;
  ledger.db.prepare('UPDATE taste_rules SET evidence=?,counter=? WHERE id=?')
    .run(JSON.stringify(merge(rule.evidence, add.evidence ?? [])), JSON.stringify(merge(rule.counter, add.counter ?? [])), id);
}

export function proposeTaste(ledger: Ledger, r: { domain: TasteDomain; rule: string; evidence: TasteEvidence[] }, now = new Date(), timezone = SYSTEM_TIMEZONE): string {
  const id = insertTaste(ledger, r, now);
  evaluateTaste(ledger, id, now, timezone);
  return id;
}

export function addEvidence(ledger: Ledger, id: string, evidence: TasteEvidence[], now = new Date(), timezone = SYSTEM_TIMEZONE): TasteStatus {
  recordTaste(ledger, id, { evidence });
  return evaluateTaste(ledger, id, now, timezone);
}

export function addCounter(ledger: Ledger, id: string, counter: TasteCounter[], now = new Date(), timezone = SYSTEM_TIMEZONE): TasteStatus {
  recordTaste(ledger, id, { counter });
  return evaluateTaste(ledger, id, now, timezone);
}

export function evaluateTaste(ledger: Ledger, id: string, now = new Date(), timezone = SYSTEM_TIMEZONE): TasteStatus {
  const rule = must(ledger, id);
  if (rule.status === 'retired') return 'retired';
  const n = episodesSince(rule, timezone);
  const next: TasteStatus = n >= TASTE_NEED ? 'active' : 'candidate';
  if (next === rule.status) return next;
  const at = now.toISOString();
  ledger.db.transaction(() => {
    if (next === 'active') {
      ledger.db.prepare("UPDATE taste_rules SET status='active', activated_at=? WHERE id=?").run(at, id);
      const version = propose(ledger, { artifact: artifact(id), body: rule.rule, author: 'dream', reason: `${n} 件事里的反应` });
      activate(ledger, artifact(id), version, 'live');
      learn(ledger, { kind: 'taste_active', artifact: artifact(id), version, line: `学到一条口味：${rule.rule}`, action: 'undo', at });
    } else {
      ledger.db.prepare("UPDATE taste_rules SET status='candidate' WHERE id=?").run(id);
      const current = live(ledger, artifact(id));
      if (current) retire(ledger, artifact(id), current.version);
      learn(ledger, { kind: 'taste_back', artifact: artifact(id), line: `这条口味先收回观察：${rule.rule}`, at });
    }
  })();
  return next;
}

export function vetoTaste(ledger: Ledger, id: string, now = new Date()): boolean {
  const rule = get(ledger, id);
  if (!rule || rule.status === 'retired') return false;
  const at = now.toISOString();
  ledger.db.transaction(() => {
    ledger.db.prepare("UPDATE taste_rules SET status='retired', retired_at=? WHERE id=?").run(at, id);
    const current = live(ledger, artifact(id));
    if (current) retire(ledger, artifact(id), current.version);
    signal(ledger, { targetKind: 'taste', targetId: id, signal: 'veto', at });
    ledger.db.prepare("UPDATE learned SET settled_at=?, settled_as='undo' WHERE artifact=? AND settled_at IS NULL").run(at, artifact(id));
  })();
  return true;
}

export function listTaste(ledger: Ledger): TasteRule[] {
  return (ledger.db.prepare(`SELECT ${COLUMNS} FROM taste_rules ORDER BY created_at, rowid`).all() as Row[]).map(parse);
}

export function tasteBlock(ledger: Ledger, domains: TasteDomain[] = [...DOMAINS]): string {
  const active = listTaste(ledger).filter((r) => r.status === 'active');
  const sections: string[] = [];
  for (const domain of DOMAINS.filter((d) => domains.includes(d))) {
    // 新生效的优先留下；超预算丢最早生效的，留下的按生效先后排。
    const newest = active.filter((r) => r.domain === domain).sort((a, b) => (b.activated_at ?? '').localeCompare(a.activated_at ?? ''));
    const kept: string[] = [];
    let tokens = estimateTokens(DOMAIN_LABEL[domain]);
    for (const r of newest) {
      const line = `- ${r.rule}`;
      tokens += estimateTokens(line);
      if (tokens > DOMAIN_TOKENS) break;
      kept.unshift(line);
    }
    if (kept.length) sections.push(`${DOMAIN_LABEL[domain]}\n${kept.join('\n')}`);
  }
  return sections.join('\n\n');
}

export function tasteViews(ledger: Ledger, timezone = SYSTEM_TIMEZONE): TasteView[] {
  const latest = (r: TasteRule) => Math.max(0, ...r.evidence.map((e) => Date.parse(e.at)));
  return listTaste(ledger).filter((r): r is TasteRule & { status: 'candidate' | 'active' } => r.status !== 'retired')
    .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || latest(b) - latest(a))
    .map((r) => ({
      id: r.id, domain: r.domain, rule: r.rule, status: r.status,
      evidence: [...r.evidence].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map((e) => ({ quote: e.quote, at: e.at, event_id: e.eventId })),
      episodes: episodesSince(r, timezone), need: TASTE_NEED,
    }));
}
