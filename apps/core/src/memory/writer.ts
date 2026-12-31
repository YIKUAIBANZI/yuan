import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import type { AssistantMessage, BotProposal, BrainId, Handoff, MessageAbout, MessageEntity, ReplySplit, RoutineProposal, SkillCard, UserMessage, ToolSummary, TaskEvent } from '@yuan/shared';
import type { MemoryBatchEdit, MemoryBatchMeta, MemoryChange, MemoryEditMeta, MemoryOp, MemorySnapshot, RedactionHit } from '@yuan/shared/memory';
import type { ForgetArchiveTombstone, ForgetTombstone } from '@yuan/shared/forget';
import { highestSeq, readArchiveLines, seqMark, zonedTimestamp } from './archive.ts';
import { clearArchiveIndex } from './search-index.ts';
import { redact } from './redact.ts';
import { MemoryRepo } from './repo.ts';
import { computeForgetScope, ForgetError, forgetCounts, forgetHash, forgetLines, forgetMandate, forgetReferences, forgetScrub, freshForgetProposal, getForgetProposal, relinkConsolidations, unfinishedForgets, writtenForms, type ForgetConfirmation, type ForgetProposal } from './forget.ts';
import { platform } from '../platform/index.ts';
import { deleteCodexThread, forgetWorkerSessions } from './worker-sessions.ts';
import type { Ledger } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { keptRoot } from '../ledger/kept.ts';
import { dropRefs } from '../ledger/refs.ts';
import { logMemory } from '../log.ts';
import { takeBackupLock } from '../ops/backup-lock.ts';
export { MemoryConflict, MemoryRejected } from './repo.ts';

export class MemoryWriter {
  private seq: number;
  private previous: string | null;
  private readonly now: () => Date;
  private readonly repo: MemoryRepo;
  // 评测留出题目录，forget 也要扫；只有真 core 传 ~/yuan-eval/heldout，测试和评测脚本不传就不碰。
  readonly heldoutDir: string | null;
  // home 是大脑和工人子进程共用的 HOME（Claude 的会话在它的 .claude/projects 下，Codex 工人的在 .yuan-codex 下），closeBrains 关掉活着的大脑会话；都只有真 core 传。
  // deleteCodexThread 只给测试换掉，默认调锁定版本的 codex 命令行。
  private readonly options: { dataDir: string; deviceId: string; timezone: string; now?: () => Date; heldoutDir?: string;
    home?: string; closeBrains?: () => Promise<void>; deleteCodexThread?: (home: string, threadId: string, codexDir: string) => void;
    onRedact?: (eventId: string, source: string, hits: RedactionHit[]) => void };
  constructor(options: MemoryWriter['options']) {
    this.options = options;
    this.heldoutDir = options.heldoutDir ?? null;
    this.seq = highestSeq(options.dataDir, options.deviceId);
    this.previous = readArchiveLines(options.dataDir, options.deviceId).at(-1)?.event_id ?? null;
    this.now = options.now ?? (() => new Date());
    this.repo = new MemoryRepo(options.dataDir, change => { this.memoryChange(change); }, this.now);
  }
  get timezone(): string { return this.options.timezone; }
  ensureMemoryRepo(): void { this.repo.ensure(); }
  readMemory(file: string): MemorySnapshot { return this.repo.read(file); }
  commitHumanEdits(): boolean { return this.repo.commitHumanEdits(); }
  editMemory(file: string, build: (current: MemorySnapshot) => MemoryOp[], meta: MemoryEditMeta) { return this.repo.edit(file, build, meta); }
  replaceMemory(file: string, baseHash: string, text: string) { return this.repo.replace(file, baseHash, text); }
  memoryChange(change: Pick<MemoryChange, 'actor' | 'text' | 'file' | 'item_ids' | 'commit' | 'src_event_ids'>): MemoryChange {
    return this.append({ ...change, type: 'memory_change', parent_event_id: this.previous });
  }
  applyMemoryBatch(edits: MemoryBatchEdit[], meta: MemoryBatchMeta) { return this.repo.applyBatch(edits, meta); }
  memoryFiles() { return this.repo.files(); }
  consolidationCommits() { return this.repo.consolidationCommits(); }
  rewrittenCommits() { return this.repo.rewrittenCommits(); }
  changesItems(commit: string) { return this.repo.changesItems(commit); }
  revertConsolidation(commit: string) { return this.repo.revertConsolidation(commit); }
  writeRepoNotes(file: string, text: string, sources: string[]) { return this.repo.writeRepoNotes(file, text, sources); }

  /** 先关掉活着的大脑会话再擦：进程不关，删掉的会话文件它还会接着写回去。 */
  async forget(confirmation: ForgetConfirmation, proposed: ForgetProposal): Promise<{ ok: true; tombstone_id: string; text: string }> {
    await this.options.closeBrains?.();
    return this.forgetExecute(confirmation, proposed);
  }
  forgetExecute(confirmation: ForgetConfirmation, proposed: ForgetProposal): { ok: true; tombstone_id: string; text: string } {
    const { dataDir, timezone, deviceId } = this.options; const { ledger } = proposed; const db = ledger.db;
    const stored = db.prepare('SELECT * FROM card_nonces WHERE nonce_hash=?').get(confirmation.nonce_hash) as ForgetConfirmation | undefined;
    const proposal = getForgetProposal(ledger, proposed.id);
    if (!proposal || !stored || !stored.used_at || stored.card_kind !== 'forget' || stored.card_id !== proposal.id || stored.confirm_method !== 'session_nonce'
      || stored.action_digest !== proposal.digest || proposed.digest !== proposal.digest
      || (Object.keys(stored) as (keyof ForgetConfirmation)[]).some(key => stored[key] !== confirmation[key])) throw new ForgetError('nonce_invalid');
    if (proposal.status !== 'pending' || !proposal.terms) throw new ForgetError('forget_preview_stale');
    let step = 'preflight'; let partial = false; const forms = writtenForms(proposal.terms);
    let finalization: { head: string; memoryPath: string; memoryBytes: Buffer | null; archivePath: string; archiveBytes: Buffer | null; previous: string | null } | undefined;
    const atomic = (path: string, bytes: string | Buffer) => {
      const temporary = `${path}.forget-${randomBytes(6).toString('hex')}`;
      try {
        const fd = openSync(temporary, 'wx', 0o600);
        try {
          const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes); let offset = 0;
          while (offset < buffer.length) offset += writeSync(fd, buffer, offset);
          fsyncSync(fd);
        } finally { closeSync(fd); }
        platform.files.rename(temporary, path); platform.files.sync(dirname(path));
      }
      finally { if (existsSync(temporary)) unlinkSync(temporary); }
    };
    const removeLines = (rows: { file: string; line: number }[], mark?: { file: string; text: string }) => {
      const grouped = new Map<string, Set<number>>();
      for (const row of rows) { const lines = grouped.get(row.file) ?? new Set<number>(); lines.add(row.line); grouped.set(row.file, lines); }
      for (const [file, removed] of grouped) {
        const path = join(dataDir, file);
        atomic(path, (mark?.file === file ? mark.text : '') + forgetLines(readFileSync(path, 'utf8')).filter((_raw, i) => !removed.has(i + 1)).join(''));
      }
    };
    let releaseBackups: (() => void) | undefined;
    try {
      // 和备份互斥：不能一边删旧快照一边有人写新快照。
      step = 'backup_lock'; releaseBackups = takeBackupLock(dataDir); step = 'preflight';
      this.repo.forgetPreflight();
      // nonce 对上以后再检查预览；HTTP 原子消费和这里之间只等了关大脑会话，预览是否过期在这里现查。
      freshForgetProposal(dataDir, this.heldoutDir, proposal);
      step = 'human_edits'; partial = true; this.commitHumanEdits();
      // 手改提交可能追加一条 memory_change；把这条 Writer 自己新写的派生记录也撤回。
      const scope = computeForgetScope(dataDir, ledger, proposal.terms, this.heldoutDir);
      this.seq = readArchiveLines(dataDir, deviceId).reduce((seq, e) => Math.max(seq, e.device_seq), this.seq);
      const last = readArchiveLines(dataDir, deviceId).at(-1);
      const lastGone = scope.archive_lines.findLast(r => last && r.event_id === last.event_id);
      // 从这里开始动手：先记成没做完，断在哪一步都能凭这份范围接着忘。
      db.prepare("UPDATE forget_proposals SET status='failed',scope_json=? WHERE id=?").run(JSON.stringify(scope), proposal.id);
      // 最后一句也要删时留下它的编号：断在后面再重启，新来的话不能用回它的号，不然会被当成收过的。
      step = 'archive'; removeLines(scope.archive_lines, last && lastGone && { file: lastGone.file, text: seqMark(last.device_seq) });
      step = 'memory'; removeLines(scope.memory_items);
      for (const card of scope.thread_cards) { const path = join(dataDir, card.file); unlinkSync(path); platform.files.sync(dirname(path)); }
      const tombstoneId = newId('tmb'); this.repo.forgetCommit(`forget ${tombstoneId}`);
      step = 'history'; this.repo.forgetFilterHistory(forms, scope.event_ids, scope.item_ids);
      relinkConsolidations(ledger, this.repo);
      step = 'backups';
      for (const backup of scope.backups) {
        const path = join(dataDir, backup.file);
        if (!lstatSync(path).isDirectory()) { unlinkSync(path); platform.files.sync(dirname(path)); continue; }
        // 整份快照：先改成隐藏名（一步原子地让它不再算一份备份），再整目录删掉。
        const doomed = join(dirname(path), `.forget-${randomBytes(6).toString('hex')}`);
        platform.files.rename(path, doomed); platform.files.sync(dirname(path)); rmSync(doomed, { recursive: true, force: true, maxRetries: 10 }); platform.files.sync(dirname(path));
      }
      step = 'files';
      for (const { file, attachment, kept } of scope.files) {
        const path = isAbsolute(file) ? file : join(dataDir, file);
        if (kept) {
          unlinkSync(path); let dir = dirname(path);
          for (; dir !== keptRoot(dataDir) && !readdirSync(dir).length; dir = dirname(dir)) rmdirSync(dir);
          platform.files.sync(dir); continue;
        }
        if (attachment || !file.endsWith('.jsonl')) { unlinkSync(path); platform.files.sync(dirname(path)); continue; }
        atomic(path, forgetLines(readFileSync(path, 'utf8')).filter(raw => !forms.some(t => raw.includes(t))).join(''));
      }
      // 订阅 CLI 的会话记得忘掉的话：先清行（行在、文件没了会续接失败），再删各家落盘的会话；全是幂等删，重跑收敛。
      step = 'sessions'; db.prepare('DELETE FROM brain_sessions').run();
      const brainDir = join(dataDir, 'brain');
      const channels = (name: string) => existsSync(join(brainDir, name)) ? readdirSync(join(brainDir, name)).map(c => join(brainDir, name, c)) : [];
      // Codex 的会话、历史、状态库散在 CODEX_HOME 各处：只留登录凭证和 config.toml，其余都删。
      const codexHome = join(brainDir, 'codex-home');
      const sessions = [...channels('pi').map(cwd => join(cwd, 'sessions')),
        ...(existsSync(codexHome) ? readdirSync(codexHome).filter(f => f !== 'config.toml' && !f.startsWith('auth')).map(f => join(codexHome, f)) : [])];
      // Claude 按 cwd 的真实路径把非字母数字换成 - 作目录名；只删元自己的 cwd 算出来的那几个。
      const { home } = this.options;
      if (home) for (const cwd of [...channels('claude'), ...channels('claude-acp')]) sessions.push(join(home, '.claude', 'projects', realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-')));
      for (const path of sessions) if (existsSync(path)) { rmSync(path, { recursive: true, force: true, maxRetries: 10 }); platform.files.sync(dirname(path)); }
      const convOf = db.prepare('SELECT conv FROM inbound WHERE id=? AND conv IS NOT NULL');
      const doomedConvs = new Set(scope.event_ids.flatMap(id => (convOf.get(id) as { conv: string } | undefined)?.conv ?? []));
      forgetWorkerSessions(db, this.options.dataDir, forms, new Set(scope.mandates.map(m => m.id)), doomedConvs, home, this.options.deleteCodexThread ?? deleteCodexThread);
      const counts = forgetCounts(scope);
      step = 'ledger'; db.pragma('secure_delete=ON');
      // 全文索引里也存着原话；随后的 VACUUM 让库文件里不留，下次搜之前从擦过的流水重建。
      clearArchiveIndex(db);
      db.transaction(() => {
        for (const row of scope.ledger_rows) {
          if (row.table === 'taste_rules') this.forgetTasteCopies(db, row.rowid);
          // 浅记没有结构要保：擦成「[已忘掉]」只会在每轮背景里留个空壳。
          // 口味、推荐、先做过的也一样：一条带着忘掉的话，擦剩的半句只会误导。
          if (row.table === 'recents' || row.table === 'taste_rules' || row.table === 'suggestions' || row.table === 'pulse_runs' || row.table === 'intro_items') { db.prepare(`DELETE FROM "${row.table}" WHERE rowid=?`).run(row.rowid); continue; }
          if (row.table === 'schedules' && db.prepare(`UPDATE schedules SET name='已遗忘',prompt='',src_event_ids='[]',
            enabled=0,next_at=NULL,recent_id=NULL,notification_key=NULL,deleted_at=coalesce(deleted_at,CURRENT_TIMESTAMP)
            WHERE rowid=? AND purpose='reminder'`).run(row.rowid).changes) continue;
          const values = row.columns.map(column => {
            if (row.table === 'consolidation_runs' && column === 'event_ids') return '[]';
            // 和 mandate 一样：清单引用的话被忘了，之后开工的步骤不再带原话来源。
            if (row.table === 'plans' && column === 'src_event_ids') return '[]';
            const current = db.prepare(`SELECT "${column}" AS v FROM "${row.table}" WHERE rowid=?`).get(row.rowid) as { v: unknown } | undefined;
            return typeof current?.v === 'string' ? forgetScrub(current.v, proposal.terms, scope.event_ids) : '[已忘掉]';
          });
          db.prepare(`UPDATE "${row.table}" SET ${row.columns.map(c => `"${c}"=?`).join(',')} WHERE rowid=?`).run(...values, row.rowid);
        }
        for (const mandate of scope.mandates) {
          const current = db.prepare('SELECT mandate,acceptance FROM tickets WHERE id=?').get(mandate.id) as { mandate: string; acceptance: string | null } | undefined;
          // 验收是主人的原话（命令、路径、评审标准）：按结构擦；擦到整列都没了就不留验收，runner 只读数组。
          const acceptance = current?.acceptance ? forgetScrub(current.acceptance, proposal.terms, scope.event_ids) : null;
          db.prepare('UPDATE tickets SET title=?,goal=?,mandate=?,acceptance=?,brief=NULL WHERE id=?').run('[已忘掉]', '[已忘掉]', forgetMandate(current?.mandate ?? '{}', proposal.terms, scope.event_ids), acceptance?.startsWith('[') ? acceptance : null, mandate.id);
          db.prepare("UPDATE ticket_versions SET files='[]' WHERE ticket_id=?").run(mandate.id);
        }
        dropRefs(db, new Set(scope.mandates.map(m => m.id)));
        // 话忘了、或文件删了，附件那行都不留。
        for (const id of scope.event_ids) db.prepare('DELETE FROM inbound_files WHERE inbound_id=?').run(id);
        // 归纳口味时从这句话里摘的一截，不一定带着关键词。
        for (const id of scope.event_ids) db.prepare("UPDATE feedback SET detail='[已忘掉]' WHERE target_kind='reply' AND target_id=? AND detail<>'button'").run(id);
        // 活动日志的标题和结果是转述，按关键词不一定擦得到：这句话起的那件事整行清空。
        for (const id of scope.event_ids) db.prepare(`UPDATE activities SET title=NULL,result=NULL
          WHERE root_id IN (SELECT a.root_id FROM inbound i JOIN activities a ON a.turn_id=i.turn_id WHERE i.id=?)`).run(id);
        // 上次断掉前删掉的附件和线索卡，账本里那行也在这里收。
        const deleted = unfinishedForgets(ledger, proposal.terms);
        for (const f of deleted.flatMap(s => s.files)) if (f.attachment && !existsSync(f.file)) db.prepare('DELETE FROM inbound_files WHERE path=?').run(f.file);
        for (const card of deleted.flatMap(s => s.thread_cards)) if (!existsSync(join(dataDir, card.file))) db.prepare('UPDATE threads SET card_path=NULL WHERE card_path IN (?,?)').run(card.file, card.file.slice('memory/'.length));
        // 摘要里可能写进了要忘的话，分不出是哪句；整表删，下次回话后从擦过的流水重折。
        db.prepare('DELETE FROM history_summaries').run();
        // 其他预览也可能复制了同一原文；撤销并清其载荷，不能从 preview 表恢复原话。
        const others = db.prepare('SELECT id,terms_json,scope_json FROM forget_proposals WHERE id<>?').all(proposal.id) as { id: string; terms_json: string | null; scope_json: string }[];
        const references = forgetReferences(scope.event_ids);
        for (const other of others) if (forms.some(term => `${other.terms_json ?? ''}${other.scope_json}`.includes(term)) || references(other.scope_json)) {
          const oldScope = JSON.parse(other.scope_json) as typeof scope;
          db.prepare("UPDATE forget_proposals SET terms_json=NULL,scope_json=?,status=CASE WHEN status='pending' THEN 'superseded' ELSE status END WHERE id=?").run(JSON.stringify(forgetCounts(oldScope)), other.id);
        }
        // 清载荷后先视为未完成；进程若在最终墓碑前退出，不能留下可执行的空预览。
        db.prepare("UPDATE forget_proposals SET status='failed',terms_json=NULL,scope_json=? WHERE id=?").run(JSON.stringify(counts), proposal.id);
      })();
      const checkpoint = () => {
        const rows = db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[];
        if (rows.some(row => row.busy !== 0)) throw new Error('checkpoint_busy');
      };
      checkpoint(); db.exec('VACUUM'); checkpoint();
      step = 'logs'; removeLines(scope.logs);
      step = 'tombstone';
      const tombstoneScope = { archive_lines: counts.archive_lines, memory_items: counts.memory_items, thread_cards: counts.thread_cards,
        backups: counts.backups, ledger_rows: counts.ledger_rows, logs: counts.logs, files: counts.files };
      const tombstone: ForgetTombstone = { tombstone_id: tombstoneId, at: zonedTimestamp(this.now(), timezone), requested_by: 'banz',
        confirmation: { method: 'session_nonce', session_hash: forgetHash(stored.session_id), nonce_hash: stored.nonce_hash }, scope: tombstoneScope };
      const path = join(dataDir, 'memory', '.tombstones.jsonl');
      const day = tombstone.at.slice(0, 10);
      const archivePath = join(dataDir, 'archive', day.slice(0, 4), day.slice(5, 7), `${day}.${encodeURIComponent(deviceId)}.jsonl`);
      finalization = { head: this.repo.forgetHead(), memoryPath: path, memoryBytes: existsSync(path) ? readFileSync(path) : null,
        archivePath, archiveBytes: existsSync(archivePath) ? readFileSync(archivePath) : null, previous: readArchiveLines(dataDir, deviceId).at(-1)?.event_id ?? null };
      const prior = existsSync(path) ? readFileSync(path, 'utf8') : '';
      atomic(path, prior + (prior && !prior.endsWith('\n') ? '\n' : '') + JSON.stringify(tombstone) + '\n');
      this.repo.forgetCommit(`tombstone ${tombstoneId}`);
      const text = `删了 ${counts.archive_lines} 条原话、${counts.memory_items} 条记忆，留了一条不含内容的墓碑`;
      // 已删的末行不能成为 parent；保留高水位，墓碑和后续消息不重用 event_id。
      this.previous = readArchiveLines(dataDir, deviceId).at(-1)?.event_id ?? null;
      this.append({ ...tombstone, type: 'tombstone', actor: 'banz', text, parent_event_id: this.previous }, undefined, 'thr-main', tombstone.at);
      db.prepare("UPDATE forget_proposals SET status='executed',executed_at=?,tombstone_id=? WHERE id=?").run(tombstone.at, tombstoneId, proposal.id);
      checkpoint();
      return { ok: true, tombstone_id: tombstoneId, text };
    } catch (error) {
      if (error instanceof ForgetError && error.code === 'forget_preview_stale') throw error;
      let tombstoneRollbackFailed = false;
      if (finalization) {
        try {
          for (const [path, bytes] of [[finalization.memoryPath, finalization.memoryBytes], [finalization.archivePath, finalization.archiveBytes]] as const) {
            if (bytes !== null) atomic(path, bytes);
            else if (existsSync(path)) { unlinkSync(path); platform.files.sync(dirname(path)); }
          }
          this.repo.forgetRollbackTombstone(finalization.head); this.previous = finalization.previous;
        } catch { tombstoneRollbackFailed = true; }
      }
      db.prepare("UPDATE forget_proposals SET status='failed',executed_at=NULL,tombstone_id=NULL WHERE id=?").run(proposal.id);
      const code = error instanceof ForgetError && error.code === 'filter_repo_missing' ? error.code : 'forget_failed';
      // 不把异常 message（可能带原文、路径或子进程输出）重新写入日志。
      logMemory(dataDir, timezone, { type: 'forget_failed', proposal_id: proposal.id, step, code, partial, tombstone_rollback_failed: tombstoneRollbackFailed,
        detail: partial ? '已有范围可能改写；未完成，需重新预览确认' : '预检失败，流水和记忆未改写' }, this.now());
      throw new ForgetError(code, step);
    } finally { releaseBackups?.(); }
  }
  /** 口味的规则是模型转述，常不含关键词：版本记录、「学到的」、夜里报告里的那几份按编号跟着没。 */
  private forgetTasteCopies(db: Ledger['db'], rowid: number): void {
    const artifact = `taste:${db.prepare('SELECT id FROM taste_rules WHERE rowid=?').pluck().get(rowid) as string}`;
    const lines = db.prepare('SELECT line FROM learned WHERE artifact=?').pluck().all(artifact) as string[];
    for (const run of db.prepare("SELECT id,report FROM dream_runs WHERE job='taste' AND report IS NOT NULL").all() as { id: number; report: string }[])
      db.prepare('UPDATE dream_runs SET report=? WHERE id=?').run(forgetScrub(run.report, lines, []), run.id);
    for (const table of ['versions', 'learned']) db.prepare(`DELETE FROM ${table} WHERE artifact=?`).run(artifact);
  }
  /** 来话落盘前叫一下：元要在它前面补一句时用。 */
  beforeUser?: (conv: string | undefined) => void;
  user(text: string, threadId = 'thr-main', channel?: string, conv?: string, replyTo?: string, about?: MessageAbout, entities?: MessageEntity[], extra: Pick<UserMessage, 'platform_msg_id' | 'folder_lines'> = {}): UserMessage {
    this.beforeUser?.(conv);
    return this.append({ type: 'user_message', actor: 'banz', text, ...(channel !== undefined && { channel }), ...(conv !== undefined && { conv }), ...(replyTo !== undefined && { reply_to: replyTo }), ...(about !== undefined && { about }), ...(entities?.length ? { entities } : {}), ...extra, parent_event_id: this.previous }, undefined, threadId);
  }
  assistant(text: string, turnId: string, inboundIds: string[], threadId = 'thr-main', channel?: string, proactive?: boolean, brain?: BrainId, reactionTo?: string,
    extra: { conv?: string; side?: { conv: string; title: string; task?: true }; bot?: { id: string; name: string; conv: string }; opened?: { conv: string; title: string }; bot_proposal?: BotProposal; routine_proposal?: RoutineProposal; skill_card?: SkillCard; splits?: ReplySplit[] } = {}): AssistantMessage {
    if (!inboundIds.length) throw new Error('回复缺少 inbound');
    // 脱敏会改长度：切点按切点之前那截脱敏后的长度挪。
    const splits = extra.splits?.map((s) => ({ ...s, at: redact(text.slice(0, s.at)).text.length }));
    return this.append({ type: 'assistant_message', actor: 'yuan', text, ...(channel !== undefined && { channel }), turn_id: turnId, inbound_ids: inboundIds,
      ...(proactive === true && { proactive: true as const }), ...(brain !== undefined && { brain }), ...(reactionTo !== undefined && { reaction_to: reactionTo }),
      ...(extra.conv !== undefined && { conv: extra.conv }), ...(extra.side !== undefined && { side: extra.side }), ...(extra.bot !== undefined && { bot: extra.bot }), ...(extra.opened !== undefined && { opened: extra.opened }), ...(extra.bot_proposal !== undefined && { bot_proposal: extra.bot_proposal }), ...(extra.routine_proposal !== undefined && { routine_proposal: extra.routine_proposal }), ...(extra.skill_card !== undefined && { skill_card: extra.skill_card }), ...(splits && { splits }), parent_event_id: inboundIds.at(-1) ?? null }, undefined, threadId);
  }
  toolSummary(text: string, turnId: string, opId: string, conv?: string): ToolSummary {
    return this.append({ type: 'tool_summary', actor: 'yuan', text, turn_id: turnId, op_id: opId, ...(conv !== undefined && { conv }), parent_event_id: this.previous });
  }
  /** handoff：元交给 bot 的票或回答，看板拿它画「元交来」的卡。 */
  taskEvent(text: string, eventId: string, ticketId: string, conv?: string, threadId?: string, handoff?: Handoff): TaskEvent {
    return this.append({ type: 'task_event', actor: 'worker', text, ticket_id: ticketId, ...(conv !== undefined && { conv }), ...(handoff && { handoff }), parent_event_id: this.previous }, eventId, threadId);
  }
  private append<T extends { type: 'user_message'; actor: 'banz'; text: string; conv?: string; reply_to?: string; about?: MessageAbout; entities?: MessageEntity[]; platform_msg_id?: string; folder_lines?: number; parent_event_id: string | null } | {
    type: 'assistant_message'; actor: 'yuan'; text: string; turn_id: string; inbound_ids: string[]; proactive?: true; brain?: BrainId; reaction_to?: string; conv?: string; side?: { conv: string; title: string; task?: true }; bot?: { id: string; name: string; conv: string }; opened?: { conv: string; title: string }; bot_proposal?: BotProposal; routine_proposal?: RoutineProposal; skill_card?: SkillCard; splits?: ReplySplit[]; parent_event_id: string | null;
  } | { type: 'tool_summary'; actor: 'yuan'; text: string; turn_id: string; op_id: string; conv?: string; parent_event_id: string | null } | { type: 'task_event'; actor: 'worker'; text: string; ticket_id: string; conv?: string; handoff?: Handoff; parent_event_id: string | null }
    | Pick<MemoryChange, 'type' | 'actor' | 'text' | 'file' | 'item_ids' | 'commit' | 'src_event_ids' | 'parent_event_id'>
    | Omit<ForgetArchiveTombstone, keyof import('@yuan/shared').EventBase> & { text: string; parent_event_id: string | null }>(input: T, eventId?: string, threadId = 'thr-main', atOverride?: string) {
    const { dataDir, deviceId, timezone } = this.options;
    const at = atOverride ?? zonedTimestamp(this.now(), timezone);
    const seq = ++this.seq;
    const redacted = redact(input.text);
    const event = { ...input, text: redacted.text, event_id: eventId ?? `evt-${deviceId}-${String(seq).padStart(6, '0')}`, device_id: deviceId,
      device_seq: seq, occurred_at: at, recorded_at: at, thread_id: threadId };
    if (redacted.hits.length) this.options.onRedact?.(event.event_id, input.type, redacted.hits);
    const day = at.slice(0, 10);
    const file = join(dataDir, 'archive', day.slice(0, 4), day.slice(5, 7), `${day}.${encodeURIComponent(deviceId)}.jsonl`);
    const newParents: string[] = [];
    for (let dir = dirname(file); !existsSync(dir); dir = dirname(dir)) newParents.push(dirname(dir));
    mkdirSync(dirname(file), { recursive: true });
    const created = !existsSync(file);
    const fd = openSync(file, 'a+');
    try {
      const size = fstatSync(fd).size;
      if (size) {
        const last = Buffer.alloc(1);
        readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 10) writeSync(fd, '\n');
      }
      const bytes = Buffer.from(`${JSON.stringify(event)}\n`);
      let offset = 0;
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (created) {
      for (const path of new Set([dirname(file), ...newParents])) platform.files.sync(path);
    }
    this.previous = event.event_id;
    return event;
  }
}
