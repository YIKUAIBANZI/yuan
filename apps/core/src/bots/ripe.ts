// 哪些领域的技能攒够了、该提一个专岗（q401）：元的专岗名单下面提醒它一句。
import type Database from 'better-sqlite3';
import { listSkills } from '../agent/skills.ts';

const MIN_SKILLS = 3;
const MIN_USES = 5;
const WINDOW_DAYS = 30;

/** 技能库里 ≥3 个、30 天里合计用过 ≥5 次、bots 表里没有哪一行（不论状态）占着这个领域的。 */
export function ripeDomains(db: Database.Database, dataDir: string, now: Date): { domain: string; skills: string[] }[] {
  const byDomain = new Map<string, string[]>();
  for (const s of listSkills(dataDir)) if (s.domain) byDomain.set(s.domain, [...byDomain.get(s.domain) ?? [], s.name]);
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000).toISOString();
  const taken = db.prepare('SELECT 1 FROM bots WHERE domain = ?');
  const ripe: { domain: string; skills: string[] }[] = [];
  for (const [domain, skills] of byDomain) {
    if (skills.length < MIN_SKILLS || taken.get(domain)) continue;
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM skill_events WHERE kind = 'used' AND at >= ? AND name IN (${skills.map(() => '?').join(',')})`).get(since, ...skills) as { n: number };
    if (n >= MIN_USES) ripe.push({ domain, skills });
  }
  return ripe;
}
