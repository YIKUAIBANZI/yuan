import { MAIN_CONV } from '@yuan/shared';
import type { Via } from '@yuan/shared';
import type { Inbound } from '../../ledger/db.ts';
import { stageReports } from '../../ledger/reports.ts';
import { logMemory } from '../../log.ts';
import { monthFull } from '../../metrics/month.ts';
import { readArchive } from '../../memory/archive.ts';
import { inboundEpisode } from '../../episodes/episodes.ts';
import { heldReport } from '../../pulse/store.ts';
import { byYuan, getConv, pendingConvs } from '../../conversations/store.ts';
import { archiveInbound } from '../../bots/assign.ts';
import { reportWork } from '../../bots/work.ts';
import { reportWake } from '../prompt.ts';
import { reportPrompt } from '../voice.ts';
import type { TurnEnd, TurnOutcome } from '../types.ts';
import { isCli } from '../brain/chain.ts';
import { steer } from './brief.ts';
import { isMonthFull } from './failures.ts';
import { finish } from './finish.ts';
import { acked, generate } from './generate.ts';
import { beginTurn } from './open.ts';
import { advancePlans, type ToolDeps } from './toolbox.ts';
import type { Result } from './turn.ts';
import { laneOf, type RunState } from './state.ts';
import type { Publisher } from './publish.ts';

function managedWorker(inbound: Inbound): boolean {
  if (inbound.source !== 'worker') return false;
  try { return (JSON.parse(inbound.body) as {report_managed?:boolean}).report_managed === true; }
  catch { return false; }
}

// 大脑连着答不上时自动重试的间隔：从 5 秒起翻倍，最长 5 分钟。
const REST_MS = 5_000;
const REST_MAX_MS = 5 * 60_000;

/** 排队和调度：每条对话一趟，挑出下一批、开一轮、跑、收尾；停止和重试也从这里进。 */
export class Queue {
  readonly tasks = new Map<string, Promise<void>>();
  // 意图旁路还没回来的调用；收尾时等它们写完再关账本。
  readonly intents = new Set<Promise<void>>();
  private readonly state: RunState;
  private readonly publisher: Publisher;
  private readonly toolDeps: ToolDeps;
  // 没答成的来话歇到几点再自动重试，n 是连着没成几次；只在内存里，重启后马上试一次。
  private readonly rests = new Map<string, { n: number; until: number }>();
  constructor(publisher: Publisher, toolDeps: ToolDeps) {
    this.state = publisher.state;
    this.publisher = publisher;
    this.toolDeps = toolDeps;
  }
  report(now: number): void {
    if (this.state.stopping.signal.aborted) return;
    try {
      stageReports(this.state.options.ledger,now,this.state.options.config.report);
      advancePlans(this.state);
      // 保留完整工人事实流水；不因定时器重试失败的用户模型回合。清单叫醒也在这条路上跑。
      const { ledger, config } = this.state.options;
      // 压着的先做结果不算：不然每秒都 pump 一次。
      const wakes = (p: Inbound) => !this.resting(p.id) && (((p.source === 'report' || p.source === 'bot') && !heldReport(ledger, p.id, this.state.now(), config.timezone)) || p.source === 'plan' || p.source === 'assign' || managedWorker(p));
      if (ledger.pending().some(wakes)) this.pumpPending(false);
      // 旁聊里派的活在旁聊里汇报、叫醒。
      for (const row of pendingConvs(ledger.db)) if (byYuan(ledger.db, row) && ledger.pendingIn(row.id).some(wakes)) this.pumpPending(false, row.id);
    } catch (error) { this.state.fail('report', `汇报没存下：${this.state.logError('report_failed', error)}`); }
  }
  kick(): void {
    if (this.state.stopping.signal.aborted) return;
    this.endRests();
    try {
      stageReports(this.state.options.ledger,Date.now(),this.state.options.config.report);
    } catch (error) { this.state.fail('report', `汇报没存下：${this.state.logError('report_failed', error)}`); }
    advancePlans(this.state);
    for (const t of this.state.turns.values()) if(t.ticket && !t.abort.signal.aborted && this.state.options.ledger.db.prepare("SELECT 1 FROM tickets WHERE id=? AND outcome='cancelled'").get(t.ticket.id)) void this.stopTicket(t.ticket.id);
    steer(this.state);
    this.pumpPending();
    for (const row of pendingConvs(this.state.options.ledger.db)) {
      if (!byYuan(this.state.options.ledger.db, row)) { this.state.options.direct?.(row.id); continue; }
      steer(this.state, row.id); this.pumpPending(true, row.id);
    }
  }
  async stop(via: Via, conv?: string): Promise<'stopped' | 'idle'> {
    // 停这个专岗就是它手上的都停。
    const lane = conv === undefined ? undefined : this.state.turns.get(laneOf(conv));
    if (lane) { lane.stopVia = via; lane.abort.abort(); lane.brain?.abort(); await lane.ended; }
    const turn = this.state.turns.get(conv ?? MAIN_CONV);
    if (!turn) return lane ? 'stopped' : 'idle';
    turn.stopVia = via;
    turn.abort.abort(); turn.brain?.abort();
    await turn.ended;
    // 这条对话没别的要做时等那一趟走完：回来马上说的下一句才叫得醒新的一趟。
    const key = conv ?? MAIN_CONV;
    if (!this.state.turns.has(key) && !this.state.pendingOf(conv).length) await this.tasks.get(key);
    return 'stopped';
  }
  /** 模型那头改过了（加、换、接上）也叫这里：没答上的那句马上重跑，不等下一次定时重试。 */
  retryWaiting(): void {
    this.endRests();
    this.retryChats();
  }
  /** 定时重试没答上的聊天；清单叫醒、专岗交回的按各自歇的时间，由 report 重试。 */
  retryChats(): void {
    if (this.state.stopping.signal.aborted) return;
    const { ledger, config } = this.state.options;
    // 只剩走 API 的大脑、这个月又花到上限：重跑还是那句，可能一等就是半个月，等调高或下个月再跑。
    const shut = monthFull(ledger, config, this.state.now()) !== null && !this.state.chain.ready().some(isCli);
    for (const { conv } of ledger.db.prepare('SELECT conv FROM brain_waits').all() as { conv: string }[]) {
      const key = conv === MAIN_CONV ? undefined : conv;
      if (shut && isMonthFull((key === undefined ? this.state.failureText : this.state.failedConvs.get(key)) ?? '')) continue;
      if (!this.state.pendingOf(key).some((p) => p.source === 'chat')) {
        ledger.db.prepare('DELETE FROM brain_waits WHERE conv=?').run(conv); continue;
      }
      const row = key === undefined ? undefined : getConv(ledger.db, key);
      if (key !== undefined && (!row || !byYuan(ledger.db, row))) continue;
      this.pumpPending(true, key);
    }
  }
  private resting(id: string): boolean { return (this.rests.get(id)?.until ?? 0) > this.state.now().getTime(); }
  private endRests(): void { for (const r of this.rests.values()) r.until = 0; }
  /** 一批没答成：report 每秒会来重试的那几种一起歇，每多一次翻倍。聊天和定时不歇：聊天每 30 秒重试，定时等别的事来了一起跑。 */
  private rest(batch: Inbound[]): void {
    const ids = batch.filter((p) => ['plan', 'bot', 'report'].includes(p.source)).map((p) => p.id);
    const n = Math.max(...ids.map((id) => this.rests.get(id)?.n ?? 0)) + 1;
    const until = this.state.now().getTime() + Math.min(REST_MS * 2 ** (n - 1), REST_MAX_MS);
    for (const id of ids) this.rests.set(id, { n, until });
  }
  private pumpPending(processInputs = true, conv?: string): void {
    // 这条对话正忙，又来了一件元交的活：另开一道做，不排在后面等。
    const lane = conv !== undefined && this.tasks.has(conv) && this.state.pendingOf(conv).some((p) => p.source === 'assign' && !this.inHand(p.id));
    const key = lane ? laneOf(conv) : conv ?? MAIN_CONV;
    if (this.tasks.has(key) || this.state.stopping.signal.aborted) return;
    this.tasks.set(key, this.pump(processInputs, conv, lane).catch((error: unknown) => {
      if (this.state.stopping.signal.aborted) return;
      const text = `消息没处理成：${this.state.logError('pump_failed', error, { conv: key })}`;
      if (conv !== undefined) { this.state.failedConvs.set(conv, text); return; }
      this.state.status = 'failed'; this.state.failureText = text;
    }).finally(() => { this.tasks.delete(key); }));
  }
  /** 建它的那一轮元还没说完：先不开口，元后面可能还在替它建定时。那一轮收尾时会再叫醒（finish.ts）。 */
  private beingMade(conv?: string): boolean { return [...this.state.turns.values()].some((t) => t.made !== undefined && t.made.conv === conv); }
  /** 派工人的那一轮还没说完话（在另一道上）：它的汇报等那一轮收了再看，同一件活不两轮同时做。 */
  private stillOn(report: Inbound): boolean { const id = reportWork(this.state.options.ledger, report)?.id; return id !== undefined && [...this.state.turns.values()].some((t) => t.ticket?.id === id); }
  /** 正在某一轮手里。 */
  private inHand(id: string): boolean { return [...this.state.turns.values()].some((t) => t.batch.some((b) => b.id === id)); }
  private async pump(processInputs: boolean, conv?: string, lane = false): Promise<void> {
    const { ledger, writer, dataDir, config } = this.state.options;
    // 本次 pump 中失败的批次等新输入再重试；汇报仍须排空，不能被失败回合卡住。
    const failed = new Set<string>();
    while (!this.state.stopping.signal.aborted) {
      // 工人结果先进入唯一流水写入口；稳定 event_id 防崩溃重放重复。
      const archived = readArchive(dataDir, config.agent.device_id);
      const known = new Set(archived.map((e) => e.event_id));
      for (const inbound of this.state.pendingOf(conv)) if ((inbound.source === 'worker' || inbound.source === 'plan') && !known.has(inbound.id)) {
        writer.taskEvent(inbound.body, inbound.id, inbound.ticket_id ?? 'unknown', conv); known.add(inbound.id);
      }
      // 压着的专岗来话等放出来那一刻才进流水：先进的话，这中间说过话的会话会当成已经看过。
      const held = new Set(this.state.pendingOf(conv).filter((p) => heldReport(ledger, p.id, this.state.now(), config.timezone)).map((p) => p.id));
      for (const inbound of this.state.pendingOf(conv)) if (['assign', 'bot', 'opener'].includes(inbound.source) && !held.has(inbound.id) && !known.has(inbound.id)) { archiveInbound(ledger, writer, inbound); known.add(inbound.id); }
      // Runner 的事实包仍完整存档，但汇报只由账本确定性路径生成。
      for (const inbound of this.state.pendingOf(conv)) if (managedWorker(inbound)) ledger.db.prepare('UPDATE inbound SET processed=1 WHERE id=?').run(inbound.id);
      const sequence = new Map(readArchive(dataDir, config.agent.device_id).map((e) => [e.event_id, e.device_seq]));
      const pending = this.state.pendingOf(conv);
      const report = lane ? undefined : pending.find(p=>p.source === 'report' && !failed.has(p.id) && !this.resting(p.id) && !held.has(p.id) && !this.stillOn(p));
      if (report) {
        const turnId = `turn-${report.id}`;
        if (ledger.hasReply(turnId)) { this.publisher.republish(turnId); continue; }
        try {
          const row = ledger.db.prepare('SELECT text FROM report_batches WHERE inbound_id=?').get(report.id) as {text:string}|undefined;
          if (!row) throw new Error('汇报事实缺失');
          ledger.db.prepare('UPDATE inbound SET episode_id=? WHERE id=?').run(inboundEpisode(ledger, report.id), report.id);
          const wake = reportWake(ledger, report.id, row.text, config.timezone, this.state.options.workers?.workers ?? {}, reportWork(ledger, report));
          if (wake) {
            const outcome = await this.spokenReport(report, row.text, wake, conv);
            if (outcome === null) return;
            if (outcome === 'failed') { failed.add(report.id); this.rest([report]); }
            continue;
          }
          const text = await this.state.voice({ prompt: reportPrompt(row.text), fallback: row.text, turnId, episodeId: report.episode_id });
          this.publisher.publishReply({ turnId, text, inboundIds: [report.id], threadId: report.thread_id ?? 'thr-main', via: this.state.proactiveVia(conv), proactive: true, files: [], conv });
        } catch (error) {
          const why = this.state.logError('report_failed', error, { turn_id: turnId });
          if (!this.state.stopping.signal.aborted) this.state.fail('report', `汇报没存下：${why}`);
          failed.add(report.id); this.rest([report]);
        }
        continue;
      }
      const inputs = pending.filter(p => p.source !== 'report' && !held.has(p.id) && (!lane || p.source === 'assign') && !this.inHand(p.id) && !(p.source === 'opener' && this.beingMade(conv)) && (processInputs || ['plan', 'bot', 'assign'].includes(p.source))).sort((a, b) => (sequence.get(a.id) ?? 0) - (sequence.get(b.id) ?? 0));
      const head = inputs.find((p) => !failed.has(p.id) && !this.resting(p.id));
      // 定时、元交来的活、到岗各自单独成一轮；chat 和工人数据、专岗交回的话一起成批。
      const solo = (p: Inbound) => p.source === 'schedule' || p.source === 'assign' || p.source === 'opener';
      const batch = !head ? [] : solo(head) ? [head] : inputs.filter((p) => !solo(p));
      const first = batch[0];
      if (!first) { if (conv === undefined && this.state.status !== 'failed') this.state.status = 'idle'; this.state.refreshStatus(conv); return; }
      const turnId = `turn-${first.id}`;
      if (ledger.hasReply(turnId)) { this.publisher.republish(turnId); continue; }
      const turn = beginTurn(this.publisher, this.intents, turnId, batch, conv, lane);
      try {
        const saved = this.state.savedReply(turnId);
        const result: Result = saved ? { kind: 'replied', text: saved.text } : await acked(this.state, turn) ?? await generate(this.toolDeps, turn);
        // core 关闭：这一轮不收尾，turns 行留在 running，下次启动由 recoverInterrupted 说明。
        if (this.state.stopping.signal.aborted) return;
        if (finish(this.publisher, turn, result) === 'failed') { for (const id of turn.consumed) failed.add(id); this.rest(turn.batch); }
      } catch (error) {
        if (this.state.stopping.signal.aborted) return;
        finish(this.publisher, turn, { kind: 'failed', text: `这句没处理成：${this.state.logError('turn_failed', error, { turn_id: turnId })}` });
        for (const id of turn.consumed) failed.add(id);
        this.rest(turn.batch);
      } finally { this.state.turns.delete(lane && conv !== undefined ? laneOf(conv) : conv ?? MAIN_CONV); turn.release(); this.state.options.turnOver?.(turn.id); this.state.refreshStatus(conv); }
    }
  }
  /** 票刚结束的汇报由前台大脑说，只能查不能动手；没说成就照旧发模板句。专岗看自己工人结果的那一轮是接着做那件活，和元交来的那一轮一样收尾。返回 null 是 core 在关，这一轮留给 recoverInterrupted。 */
  private async spokenReport(report: Inbound, template: string, wake: { text: string; ticket: string }, conv?: string): Promise<TurnOutcome | null> {
    const { writer, dataDir, config } = this.state.options;
    // 记在汇报所属的线索上：按线索取历史时，这一轮才看得到自己的来话。
    if (!readArchive(dataDir, config.agent.device_id).some((e) => e.event_id === report.id)) writer.taskEvent(wake.text, report.id, wake.ticket, conv, report.thread_id ?? undefined);
    const turn = beginTurn(this.publisher, this.intents, `turn-${report.id}`, [report], conv);
    try {
      const saved = this.state.savedReply(turn.id);
      let result: Result;
      // 大脑抛错也要落到模板句上，不能让这条汇报丢了。
      try { result = saved ? { kind: 'replied', text: saved.text } : await generate(this.toolDeps, turn); } catch (error) { result = { kind: 'failed', text: error instanceof Error ? error.message : String(error) }; }
      if (this.state.stopping.signal.aborted) return null;
      // 中途主人插了话，这一轮就是回他的，照常收尾。
      if (turn.ticket || turn.source === 'chat' || (result.kind === 'replied' && result.text.trim() !== '')) return finish(this.publisher, turn, result);
      logMemory(dataDir, config.timezone, { type: 'report_spoken_failed', turn_id: turn.id, kind: result.kind, text: result.text });
      const via = this.state.proactiveVia(conv);
      // 被点了停就不等模型，照模板句交代。
      const text = await this.state.voice({ prompt: reportPrompt(template), fallback: template, turnId: turn.id, episodeId: turn.episodeId, signal: turn.abort.signal });
      this.publisher.publishReply({ turnId: turn.id, text, inboundIds: [report.id], threadId: turn.threadId, via, proactive: true, files: [], conv });
      const end: TurnEnd = { turnId: turn.id, source: turn.source, via, outcome: 'replied', scheduleName: null, inboundIds: [report.id], text };
      for (const cb of this.state.endCbs) cb(end);
      return 'replied';
    } finally { this.state.turns.delete(conv ?? MAIN_CONV); turn.release(); this.state.options.turnOver?.(turn.id); this.state.refreshStatus(conv); }
  }
  /** 停掉 bot 正在做这张票的那一轮。 */
  async stopTicket(ticketId: string): Promise<void> {
    const turn = [...this.state.turns.values()].find((t) => t.ticket?.id === ticketId);
    if (turn) await this.stop('web', turn.conv);
  }
}
