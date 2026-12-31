// 一张票交了哪些文件、哪些是给主人看的；结果卡、汇报下面那张图和渠道补发的图看同一份。
import { existsSync } from 'node:fs';
import { relative } from 'node:path';
import type { AgentFile, DeliveryCheck, ReportTicket } from '@yuan/shared';
import { imageSize } from '../agent/image-size.ts';
import { IMAGE, selectDeliverables } from '../workers/deliverables.ts';
import { slashed } from '../platform/paths.ts';
import type { Ledger } from './db.ts';

type Round = { deliverables?: string[]; deliverables_marked?: boolean; task_dir?: string; delivery?: DeliveryCheck[] };

export function deliveredFiles(ledger: Ledger, id: string): { artifacts: AgentFile[]; docs: AgentFile[]; rounds: Round[] } {
  const { db } = ledger;
  const artifacts = db.prepare('SELECT * FROM agent_files WHERE ticket_id=? ORDER BY rowid').all(id) as (AgentFile & { archived_at: string | null })[];
  // 每轮交活都可能标关键交付物，合起来算；一轮都没标才按文档挑。有仓库的票停在等主人时交的也算。
  const rounds = (db.prepare("SELECT body FROM inbound WHERE ticket_id=? AND source='worker' AND (json_extract(body,'$.outcome')='done' OR json_extract(body,'$.task_dir') IS NULL) ORDER BY rowid").all(id) as { body: string }[])
    .map(r => JSON.parse(r.body) as Round);
  const marked = rounds.some(r => r.deliverables) ? rounds.flatMap(r => r.deliverables ?? []) : undefined;
  // 工人一轮都没亲手标时，任务目录顶层的图也算：画图的活，图就是成品，看板上缩略卡直接看得到。
  // （runner 记的 deliverables 是筛过的结果，标没标看 deliverables_marked。）
  const root = rounds.at(-1)?.task_dir;
  const picked = new Set(selectDeliverables(artifacts, marked, root).map(f => f.id));
  const pictures = !rounds.some(r => r.deliverables_marked) ? artifacts.filter(f => IMAGE.test(f.name) && !(root ? slashed(relative(root, f.path)) : f.rel_path ?? f.name).includes('/')) : [];
  // 归档了的文档不列，到设置 → 归档里恢复。
  return { artifacts, docs: artifacts.filter(f => (picked.has(f.id) || pictures.includes(f)) && !f.archived_at), rounds };
}

/** 最能说明结果的那张图：工人最近一次标的交付物里头一张；一次都没标就取给主人看的里头一张。归档了的、文件不在了的不给。 */
export function coverFile(ledger: Ledger, id: string): AgentFile | undefined {
  const { docs, rounds } = deliveredFiles(ledger, id);
  const pictures = docs.filter(f => IMAGE.test(f.name) && existsSync(f.path));
  const marked = rounds.findLast(r => r.deliverables_marked)?.deliverables;
  return marked ? marked.flatMap(path => pictures.find(f => f.path === path) ?? [])[0] : pictures[0];
}
export function coverOf(ledger: Ledger, id: string): ReportTicket['cover'] {
  const f = coverFile(ledger, id);
  return f && { id: f.id, name: f.name, size: f.size, ...imageSize(f.path) };
}
