import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { ConsolidationRun, MemoryBatchEdit, MemoryOp, MemorySnapshot } from '@yuan/shared/memory';
import type { Config } from '../config.ts';
import type { Ledger } from '../ledger/db.ts';
import { logConsolidate, logFailure } from '../log.ts';
import { dataBlock } from '../agent/data.ts';
import { isBanzSaid, readArchiveLines, zonedTimestamp, type ReadableArchiveLine as ArchiveLine } from './archive.ts';
import { isMemoryStatus, memoryId, parseMemory, tagLine } from './format.ts';
import type { MemoryItem } from './format.ts';
import { live } from '../versions/index.ts';
import { syncPrompt } from '../dream/prompts.ts';
import { relinkConsolidations } from './forget.ts';
import { memoryJob } from './jobs.ts';
import { memoryJSON, memoryModelTier, MemoryModelError } from './llm.ts';
import type { MemoryModelOptions, ModelTier } from './llm.ts';
import { memoryFile } from './paths.ts';
import { redact } from './redact.ts';
import { ROLES } from '../metrics/calls.ts';
import { MemoryConflict, MemoryRejected } from './writer.ts';
import type { MemoryWriter } from './writer.ts';
import { turnEpisode } from '../episodes/episodes.ts';
import type { Lane } from '../agent/intent.ts';

const source = z.array(z.string().min(1)).min(1);
// 行尾注释写作 <!-- m:ID … -->，模型常把 m: 一起抄进 id；只去这个前缀，其余仍按未知 id 拒绝。
const itemId = z.string().transform(v => v.trim().replace(/^m:/, ''));
const candidate = z.object({ kind: z.enum(['state', 'preference', 'event']), file: z.string().min(1), section: z.string().min(1),
  status: z.enum(['stated', 'confirmed', 'proposed', 'clue', 'external']), text: z.string().min(1), condition: z.string().nullable().optional(), src: source });
const actionsSchema = z.object({ actions: z.array(z.discriminatedUnion('op', [
  candidate.extend({ op: z.literal('add') }), z.object({ op: z.literal('update'), id: itemId, text: z.string(), condition: z.string().nullable().optional(), src: source }),
  z.object({ op: z.literal('supersede'), id: itemId, replacement: candidate }), z.object({ op: z.literal('keep'), id: itemId }),
])) });
type Action = z.infer<typeof actionsSchema>['actions'][number];
type Counts = { add: number; update: number; supersede: number; keep: number };
export type ConsolidateResult = { status: 'ok' | 'noop' | 'failed'; commit?: string; eventIds: string[]; actions: Counts; error?: string };
export type ConsolidateOptions = MemoryModelOptions & {
  dataDir: string; config: Config; ledger: Ledger; writer: MemoryWriter; variant: 'purpose' | 'verify'; now?: () => Date;
  afterCommit?: () => void;
};
const VARIANTS = ['purpose', 'verify'] as const;
// 发版文本：通用规则加这一种整理的指令。启动时同步进 versions 表，用的时候只读表里的 live。
export const consolidationTemplate = (variant: 'purpose' | 'verify'): string =>
  readFileSync(new URL('../../prompts/memory-rules.md', import.meta.url), 'utf8') + '\n\n'
  + readFileSync(new URL(`../../prompts/consolidate-${variant}.md`, import.meta.url), 'utf8');
function promptTemplate(ledger: Ledger, variant: 'purpose' | 'verify'): string {
  const body = live(ledger, `prompt:consolidate-${variant}`)?.body;
  if (!body) throw new Error(`prompt:consolidate-${variant} 没有 live 版本`);
  return body;
}
export function syncPromptReleases(ledger: Ledger): void {
  for (const variant of VARIANTS) syncPrompt(ledger, `prompt:consolidate-${variant}`, consolidationTemplate(variant));
}
// 按道取材的规则在提示词里，这里只给每句标上它那件事的道。
export function consolidationPrompt(input: { template: string; memory: { file: string; text: string }[]; events: ArchiveLine[]; references?: ArchiveLine[]; lanes?: ReadonlyMap<string, Lane> }): string {
  const line = (e: ArchiveLine) => `${e.event_id} | ${e.occurred_at} | ${e.actor} | ${input.lanes?.get(e.event_id) ?? 'chat'} | ${redact(e.text).text}`;
  return input.template + '\n\n'
    + dataBlock('memory', input.memory.map(m => `${m.file}\n${redact(m.text).text}`).join('\n\n')) + '\n\n'
    + dataBlock('archive', input.events.map(line).join('\n')) + (input.references?.length ? '\n\n' + dataBlock('archive_sources', input.references.map(line).join('\n')) : '');
}
// 没归到 episode 的（老话、汇报以外的系统话）查不到，按 chat。
export function eventLanes(ledger: Ledger, events: ArchiveLine[]): Map<string, Lane> {
  const lane = ledger.db.prepare('SELECT lane FROM episodes WHERE id=?');
  const inbound = ledger.db.prepare('SELECT episode_id FROM inbound WHERE id=?');
  const lanes = new Map<string, Lane>();
  for (const e of events) {
    const episode = e.type === 'user_message' ? (inbound.get(e.event_id) as { episode_id: string | null } | undefined)?.episode_id
      : e.type === 'assistant_message' ? turnEpisode(ledger, e.turn_id) : null;
    const row = episode ? lane.get(episode) as { lane: Lane } | undefined : undefined;
    if (row) lanes.set(e.event_id, row.lane);
  }
  return lanes;
}
// 定时提示词和元主动发的话不是主人说的，不进整理（G6）。
export const ownerTalk = (e: ArchiveLine) => e.type === 'user_message' ? !e.channel?.startsWith('schedule:') : e.type === 'assistant_message' && e.proactive !== true;
function progress(ledger: Ledger, device: string): number {
  return (ledger.db.prepare('SELECT last_consolidated_seq AS seq FROM memory_progress WHERE device_id=?').get(device) as { seq: number } | undefined)?.seq ?? 0;
}
function saveRun(ledger: Ledger, run: ConsolidationRun, status: ConsolidateResult['status'], commit?: string, error?: string): void {
  ledger.db.prepare(`INSERT INTO consolidation_runs(id,device_id,day,variant,model,status,from_seq,to_seq,commit_sha,event_ids,started_at,finished_at,error)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,commit_sha=excluded.commit_sha,finished_at=excluded.finished_at,error=excluded.error`)
    .run(run.id, run.device_id, run.day, run.variant, run.model, status, run.from_seq, run.to_seq, commit ?? null, JSON.stringify(run.event_ids), run.started_at, run.finished_at, error ?? null);
}
function advance(ledger: Ledger, device: string, to: number, at: string): void {
  ledger.db.prepare(`INSERT INTO memory_progress(device_id,last_consolidated_seq,last_consolidated_at) VALUES(?,?,?)
    ON CONFLICT(device_id) DO UPDATE SET last_consolidated_seq=excluded.last_consolidated_seq,last_consolidated_at=excluded.last_consolidated_at
    WHERE excluded.last_consolidated_seq>COALESCE(memory_progress.last_consolidated_seq,0)`).run(device, to, at);
}
export function recoverConsolidation({ writer, ledger, config, now }: Pick<ConsolidateOptions, 'writer' | 'ledger' | 'config' | 'now'>): void {
  relinkConsolidations(ledger, writer);
  for (const entry of writer.consolidationCommits()) {
    if (entry.device !== config.agent.device_id || entry.to <= progress(ledger, entry.device)) continue;
    ledger.db.transaction(() => {
      advance(ledger, entry.device, entry.to, entry.run?.finished_at ?? (now?.() ?? new Date()).toISOString());
      if (entry.run) saveRun(ledger, entry.run, 'ok', entry.commit);
    })();
  }
}
const normalized = (s: string) => s.normalize('NFKC').trim().replace(/\s+/gu, ' ');
function editsFor(options: ConsolidateOptions, files: ({ file: string } & MemorySnapshot)[], backfills: MemoryBatchEdit[], actions: Action[], all: ArchiveLine[], counts: Counts, date: string): MemoryBatchEdit[] {
  const byId = new Map(all.map(e => [e.event_id, e]));
  const edits = new Map(backfills.map(e => [e.file, e]));
  const docs = files.filter(f => !f.file.startsWith('threads/')).map(f => ({ ...f, doc: parseMemory(f.text) }));
  const edit = (file: string): MemoryBatchEdit => {
    if (file === 'MEMORY.md' || file.startsWith('threads/') || file.startsWith('observations/') || file.startsWith('repos/')) throw new Error('整理只写长期记忆文件');
    const existing = edits.get(file); if (existing) return existing;
    const snapshot = files.find(f => f.file === file) ?? options.writer.readMemory(file);
    const next = { file, baseHash: snapshot.hash, ops: [] as MemoryOp[] }; edits.set(file, next); return next;
  };
  // 眼下看得见的条目，按文字找；这一批里取代、改写过的跟着变，后面的动作才不会对着旧样子做。
  const seen = new Map<string, Pick<MemoryItem, 'id' | 'status'>>();
  const key = (file: string, text: string) => `${file}\0${normalized(text)}`;
  for (const file of docs) for (const item of file.doc.items) if (!item.supersededBy) seen.set(key(file.file, item.text), item);
  const unsee = (file: string, item: MemoryItem) => { if (seen.get(key(file, item.text))?.id === item.id) seen.delete(key(file, item.text)); };
  const prepare = (input: { text: string; condition?: string | null; src: string[] }): string => {
    if (input.src.some(id => !byId.has(id))) throw new MemoryRejected('src_unknown');
    // 条件留没留全由模型判：拿原话逐字比对会把换了说法的、原话里碰巧带「但是」的整条丢掉。
    const condition = [...new Set(input.condition?.split(/[，,；;。、]/u).map(clause => clause.trim()))]
      .filter(clause => clause && !input.text.includes(clause)).join('；');
    return condition ? `${input.text}（条件：${condition}）` : input.text;
  };
  // D26①：stated/confirmed 的依据只留 Banz 原话；一条原话都没有就降为 proposed，保留原依据供核对。
  const sourced = <S extends string | undefined>(status: S, src: string[]): { status: S | 'proposed'; src: string[] } => {
    if (status !== 'stated' && status !== 'confirmed') return { status, src };
    const said = src.filter(id => isBanzSaid(byId.get(id)));
    return said.length ? { status, src: said } : { status: 'proposed', src };
  };
  const add = (input: z.infer<typeof candidate>): { id?: string; written?: true; promoted?: true } | null => {
    if (input.kind === 'event') return null;
    const text = prepare(input);
    const file = memoryFile(options.dataDir, input.file);
    const at = key(file, redact(text).text);
    const { status, src } = sourced(input.status, input.src);
    const same = seen.get(at);
    if (same) {
      // 文字没变、主人点了头：就地把元的建议转正，不然会被当成重复，一直停在 proposed。
      if (!same.id || same.status !== 'proposed' || (status !== 'stated' && status !== 'confirmed')) return { id: same.id };
      edit(file).ops.push({ type: 'update', id: same.id, status, src }); same.status = status; counts.update++;
      return { id: same.id, promoted: true };
    }
    const id = memoryId();
    edit(file).ops.push({ type: 'add', id, section: input.section, status, text, src, at: date }); seen.set(at, { id, status });
    return { id, written: true };
  };
  // 主人亲口定的、亲手写的，要有他的原话才能改写或取代；没有就留着原来那条。
  const ownerSet = (item: MemoryItem) => item.status === 'stated' || item.status === 'confirmed' || item.by !== 'yuan';
  for (const action of actions) {
    if (action.op === 'keep') { counts.keep++; continue; }
    if (action.op === 'add') { if (add(action)?.written) counts.add++; continue; }
    const file = docs.find(f => f.doc.items.some(i => i.id === action.id));
    const old = file?.doc.items.find(i => i.id === action.id);
    if (!file || !old) throw new Error('整理引用未知记忆 id');
    if (old.supersededBy) { counts.keep++; continue; }
    const basis = action.op === 'supersede' ? action.replacement.src : action.src;
    if (ownerSet(old) && !basis.some(id => isBanzSaid(byId.get(id)))) { counts.keep++; continue; }
    if (action.op === 'supersede') {
      const next = add(action.replacement);
      if (!next?.id || next.id === old.id) { if (!next?.promoted) counts.keep++; continue; }
      const target = edit(file.file); target.ops.push({ type: 'supersede', id: action.id, by: next.id }); unsee(file.file, old); old.supersededBy = next.id; target.srcEventIds = [...new Set([...(target.srcEventIds ?? []), ...action.replacement.src])]; counts.supersede++;
    } else {
      const text = prepare(action);
      const { status, src } = sourced(old.status, action.src);
      if (status && !isMemoryStatus(status)) throw new Error('记忆状态无效');
      edit(file.file).ops.push({ type: 'update', id: action.id, text, status, src }); counts.update++;
      unsee(file.file, old); old.text = redact(text).text; old.status = status; seen.set(key(file.file, old.text), old);
    }
  }
  return [...edits.values()];
}
export async function consolidate(options: ConsolidateOptions): Promise<ConsolidateResult> {
  return memoryJob(options.dataDir, async () => {
    const { dataDir, config, ledger, writer, variant } = options;
    const now = options.now ?? (() => new Date()); const started = now();
    let model: ModelTier = memoryModelTier(config, options.model); let tokens = 0;
    let result: ConsolidateResult = { status: 'noop', eventIds: [], actions: { add: 0, update: 0, supersede: 0, keep: 0 } };
    let run: ConsolidationRun | undefined;
    try {
      writer.commitHumanEdits(); recoverConsolidation(options);
      const from = progress(ledger, config.agent.device_id) + 1;
      const all = readArchiveLines(dataDir); const device = all.filter(e => e.device_id === config.agent.device_id);
      const batch = device.filter(e => e.device_seq >= from && ownerTalk(e));
      result.eventIds = batch.map(e => e.event_id);
      if (!batch.length) return result;
      run = { id: randomUUID(), device_id: config.agent.device_id, day: zonedTimestamp(started, config.timezone).slice(0, 10), variant, model,
        from_seq: from, to_seq: device.at(-1)?.device_seq ?? from, event_ids: result.eventIds, started_at: started.toISOString(), finished_at: started.toISOString() };
      for (let retry = 0; retry < 3; retry++) {
        writer.commitHumanEdits();
        const backfills: MemoryBatchEdit[] = [];
        // 仓库经验是工人写给工人的，不进长期记忆的整理，也不让整理模型看到。
        const files = writer.memoryFiles().filter(file => !file.file.startsWith('repos/')).map(file => {
          if (file.file === 'MEMORY.md' || file.file.startsWith('threads/') || file.file.startsWith('observations/')) return file;
          const doc = parseMemory(file.text); const ops: MemoryOp[] = [];
          for (const item of doc.items.filter(i => !i.id)) {
            const id = memoryId(); const line = doc.lines[item.lineIndex]; if (!line) continue;
            ops.push({ type: 'backfill_id', lineIndex: item.lineIndex, id });
            line.raw = tagLine(line.raw, { id, src: [], at: now().toISOString().slice(0, 10), by: 'banz' });
          }
          if (ops.length) backfills.push({ file: file.file, baseHash: file.hash, ops });
          return { ...file, text: doc.lines.map(line => line.raw + line.eol).join('') };
        });
        // verify 也要能核对旧条 src 指向的原话；旧依据与本批新流水分块。
        const context = [...new Map([...batch, ...all.filter(e => (e.type === 'user_message' || e.type === 'assistant_message') && files.some(f => f.text.includes(e.event_id)))].map(e => [e.event_id, e])).values()]
          .sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at) || a.device_seq - b.device_seq);
        const answer = await memoryJSON({ ...options, prompt: consolidationPrompt({ template: promptTemplate(options.ledger, variant), memory: files, events: batch, references: context.filter(e => !result.eventIds.includes(e.event_id)), lanes: eventLanes(ledger, context) }), parse: v => actionsSchema.parse(v), record: { ledger: options.ledger, dataDir: options.dataDir, role: ROLES.consolidate }, onAttempt: tier => { model = tier; } });
        tokens += answer.tokens; model = answer.model; run.model = model; run.finished_at = now().toISOString();
        result.actions = { add: 0, update: 0, supersede: 0, keep: 0 };
        const edits = editsFor(options, files, backfills, answer.value.actions, all, result.actions, run.day);
        try { result.commit = writer.applyMemoryBatch(edits, { by: 'yuan', message: `consolidate: ${variant} ${run.day}`, srcEventIds: result.eventIds, checks: files.map(f => ({ file: f.file, hash: f.hash })), run }).commit; }
        catch (error) { if (error instanceof MemoryConflict && retry < 2) continue; throw error; }
        options.afterCommit?.();
        const completed = run;
        ledger.db.transaction(() => { advance(ledger, completed.device_id, completed.to_seq, completed.finished_at); saveRun(ledger, completed, 'ok', result.commit); })();
        result.status = 'ok'; return result;
      }
    } catch (error) {
      logFailure(dataDir, config.timezone, 'consolidate_failed', error);
      if (error instanceof MemoryModelError) { model = error.model; tokens += error.tokens; }
      const logged = logFailure(dataDir, config.timezone, 'consolidate_failed', error);
      result = { ...result, status: 'failed', error: error instanceof MemoryRejected ? error.reason : error instanceof MemoryModelError ? error.message : logged };
      if (run) {
        run.model = model; run.finished_at = now().toISOString();
        try { saveRun(ledger, run, 'failed', result.commit, result.error); } catch { /* 数据库本身失效仍通过 failed 和日志显式报告；git trailer 保留恢复依据。 */ }
      }
    } finally { logConsolidate(dataDir, config.timezone, { status: result.status, variant, model, actions: result.actions, tokens }, now()); }
    return result;
  });
}
