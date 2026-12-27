// 清单里交给专岗的一步：派出去时带上直接上游的交接单，做完由它自己填一张交接单交回来。
// 交接单是专岗自己说的，只有「文件在不在、每条填没填」由 core 查过。
import { existsSync, statSync } from 'node:fs';
import { z } from 'zod';
import type { HandBack, PeerAsk, Ticket, Upstream } from '@yuan/shared';
import type { YuanTool } from '../agent/types.ts';
import type { Ledger } from '../ledger/db.ts';
import { resultDigest } from '../ledger/worker-results.ts';
import { selectDeliverables } from '../workers/deliverables.ts';
import { workerName } from '../workers/task-dir.ts';
import { botTicket } from './assign.ts';
import { liveBots } from './store.ts';

export type RelayMandate = { deliverable: string; acceptance: string[]; context?: string; avoid?: string; relay?: { plan: string; key: string }; upstream?: Upstream[]; hand?: HandBack; peer?: { ticket: string; name: string; open: boolean } };
export const relayMandate = (t: Pick<Ticket, 'mandate'>) => JSON.parse(t.mandate) as RelayMandate;
export const inRelay = (ledger: Ledger, ticketId: string) =>
  !!ledger.db.prepare("SELECT 1 FROM tickets WHERE id=? AND json_extract(mandate,'$.relay.plan') IS NOT NULL").get(ticketId);

/** 没填交接单就收尾的：话留着，每条都算没说清，由元来判。 */
export const unfilled = (acceptance: string[], text: string, files: string[]): HandBack =>
  ({ summary: text, outputs: files.map((path) => ({ path, what: '' })), checks: acceptance.map((item) => ({ item, met: 'unknown', how: '' })), decisions: [], open: [] });
/** 每条都做到了、也没留问题：不用叫醒元，直接开下一步。 */
export const clean = (hand: HandBack | undefined) => !!hand && hand.open.length === 0 && hand.checks.every((c) => c.met === 'yes');

/** 一步做完后往下传的东西。工人做的步骤没有交接单，用它的结果摘要和产物顶上。 */
export function upstreamOf(ledger: Ledger, step: { key: string; title: string }, ticket: Ticket): Upstream | undefined {
  const bot = botTicket(ledger, ticket.id);
  if (bot) {
    const hand = relayMandate(ticket).hand;
    return hand && { key: step.key, title: step.title, by: bot.bot.name, hand };
  }
  const row = ledger.db.prepare(`SELECT i.body,a.worker FROM inbound i JOIN assignments a ON a.ticket_id=i.ticket_id WHERE i.source='worker' AND i.ticket_id=? ORDER BY i.rowid DESC,a.rowid DESC LIMIT 1`).get(ticket.id) as { body: string; worker: string } | undefined;
  if (!row) return undefined;
  const facts = JSON.parse(row.body) as { artifacts?: { path: string; name?: string }[]; deliverables?: string[]; task_dir?: string };
  const outputs = selectDeliverables(facts.artifacts ?? [], facts.deliverables, facts.task_dir).map((a) => ({ path: a.path, what: '' }));
  return { key: step.key, title: step.title, by: workerName(ledger, row.worker), hand: { summary: resultDigest(row.body, ticket), outputs, checks: [], decisions: [], open: [] } };
}
export const goneFile = (ups: Upstream[]) => ups.flatMap((u) => u.hand.outputs).find((o) => !existsSync(o.path))?.path;

const line = z.string().trim().min(1);
const handArgs = z.strictObject({ summary: line, outputs: z.array(z.strictObject({ path: line, what: line })).default([]),
  checks: z.array(z.strictObject({ n: z.number().int(), met: z.enum(['yes', 'no', 'unknown']), how: line })), decisions: z.array(line).default([]), open: z.array(line).default([]) });
const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });

/** resolve 把它写的路径变成能读的绝对路径，读不到就抛。 */
export function handTool(acceptance: string[], resolve: (path: string) => string, done: (hand: HandBack) => void): YuanTool {
  const strs = { type: 'array', items: { type: 'string' } };
  return {
    name: 'hand_back', label: '填交接单',
    description: ['这一步做完时填一次，下一步的人只看得到这张单子和你交的文件，看不到你的过程。填完说一句结论，这一轮就结束。',
      'summary 结论，两三句；outputs 交的文件（path 路径，what 是什么），没有文件就空着；checks 把「怎么算好」逐条填上（n 是第几条，met 照实填 yes / no / unknown，how 你怎么看出来的）；decisions 你定了什么，还有要提醒下一步的事（哪个数是推断的、哪处没查）；open 只写不先解决、下一步就没法做，得元或主人来定的，没有就空着。',
      '没验过的填 unknown，别填 yes。有 no、unknown 或 open，元会先来看；都做到了就直接交给下一步。'].join('\n'),
    parameters: { type: 'object', properties: { summary: { type: 'string' },
      outputs: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, what: { type: 'string' } }, required: ['path', 'what'], additionalProperties: false } },
      checks: { type: 'array', items: { type: 'object', properties: { n: { type: 'integer' }, met: { type: 'string', enum: ['yes', 'no', 'unknown'] }, how: { type: 'string' } }, required: ['n', 'met', 'how'], additionalProperties: false } },
      decisions: strs, open: strs }, required: ['summary', 'checks'], additionalProperties: false },
    execute: async (_id, raw) => {
      const p = handArgs.parse(raw);
      const checks = acceptance.map((item, i) => {
        const c = p.checks.find((x) => x.n === i + 1);
        if (!c) throw new Error(`第 ${i + 1} 条没填：${item}`);
        return { item, met: c.met, how: c.how };
      });
      const outputs = p.outputs.map((o) => {
        const path = resolve(o.path);
        if (!statSync(path, { throwIfNoEntry: false })) throw new Error(`没有这个文件：${o.path}`);
        return { path, what: o.what };
      });
      done({ summary: p.summary, outputs, checks, decisions: p.decisions, open: p.open });
      return say('交接单收下了。说一句结论，这一轮就结束。');
    },
  };
}

/** 能问的上游：直接上一步、是专岗做的、还在岗。 */
export function peersOf(ledger: Ledger, ticketId: string): { ticket: string; key: string; name: string }[] {
  const t = botTicket(ledger, ticketId); const m = t && relayMandate(t);
  if (!m?.relay || !m.upstream?.length) return [];
  const live = new Set(liveBots(ledger.db).map((b) => b.id));
  return m.upstream.flatMap(({ key }) => {
    const row = ledger.db.prepare('SELECT ticket_id FROM plan_steps WHERE plan_id=? AND key=?').get(m.relay?.plan, key) as { ticket_id: string | null } | undefined;
    const up = row?.ticket_id ? botTicket(ledger, row.ticket_id) : undefined;
    return up && live.has(up.bot.id) && up.bot.id !== t?.bot.id ? [{ ticket: up.id, key, name: up.bot.name }] : [];
  });
}
/** 每步只能问上一步一个来回：再有不清楚的问元。 */
export function peerTool(peers: { ticket: string; key: string; name: string }[], used: boolean, ask: (question: string, peer: { ticket: string; name: string }) => void): YuanTool {
  return {
    name: 'ask_peer', label: '问上一步',
    description: `上一步交的东西里有一处不清楚、不问做不下去：问做那一步的人（${peers.map((p) => p.name).join('、')}）。整步只能问一次，把要问的一次问全。调完说一句在等什么，这一轮就结束；他答了会再叫你接着做。会改变结果、花钱、往外发的事不归他定，用 ask_yuan。`,
    parameters: { type: 'object', properties: { to: { type: 'string', enum: peers.map((p) => p.name) }, question: { type: 'string' } }, required: ['to', 'question'], additionalProperties: false },
    execute: async (_id, raw) => {
      const p = z.strictObject({ to: line, question: line }).parse(raw);
      const peer = peers.find((x) => x.name === p.to);
      if (!peer) throw new Error(`只能问：${peers.map((x) => x.name).join('、')}`);
      if (used) throw new Error('这一步已经问过一次了，还不清楚用 ask_yuan。');
      ask(p.question, peer);
      return say(`问题转给「${peer.name}」了。这一轮到此为止，说一句你在等什么。`);
    },
  };
}

/** 做这张票时问过谁、对方怎么答的，给看板。 */
export function asksOf(ledger: Ledger, ticketId: string): PeerAsk[] {
  const rows = ledger.db.prepare("SELECT id,source,body,created_at FROM inbound WHERE (ticket_id=@id AND (source='bot' OR id LIKE 'answer:%')) OR id=@ask ORDER BY rowid")
    .all({ id: ticketId, ask: `ask:${ticketId}` }) as { id: string; source: string; body: string; created_at: string }[];
  const out: PeerAsk[] = [];
  for (const r of rows) {
    const b = JSON.parse(r.body) as { kind: string; text: string; to?: string };
    if (b.kind === 'question' || b.kind === 'ask') out.push({ to: b.to ?? null, question: b.text, at: r.created_at });
    else if (b.kind === 'answer') { const last = out.findLast((a) => a.answer === undefined); if (last) { last.answer = b.text; last.answered_at = r.created_at; } }
  }
  return out;
}
