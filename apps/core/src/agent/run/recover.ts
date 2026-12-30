import { isVia, MAIN_CONV } from '@yuan/shared';
import type { Inbound } from '../../ledger/db.ts';
import { settleRun, type TicketEnd } from '../../bots/assign.ts';
import { botOfConv } from '../../bots/store.ts';
import { reportWork } from '../../bots/work.ts';
import { inRelay } from '../../bots/relay.ts';
import { replayStates } from '../replay-tools.ts';
import { endTurn, failRunningSteps, interruptedText } from '../turns.ts';
import { interruptedPrompt } from '../voice.ts';
import type { TurnEnd, TurnOutcome, TurnSource } from '../types.ts';
import { dueReminder, lateReminder } from './reminder.ts';
import { relayOf, type ReplayState } from './turn.ts';
import type { RunState } from './state.ts';
import type { Publisher } from './publish.ts';

// 断了多久以内自动重跑：重启、换包几分钟就回来；隔了几个钟头的早报、过了点的事不补，只说一声。
// 主人没再开口的重跑不改 started_at，所以一轮要是每次都把 core 弄崩，最多也只折腾这么久。
const REDO_MS = 60 * 60_000;

/** 启动时收拾上次没收尾的轮。 */
export class Recovery {
  private readonly recovering = new Set<string>();
  private readonly state: RunState;
  private readonly publisher: Publisher;
  constructor(publisher: Publisher) {
    this.publisher = publisher;
    this.state = publisher.state;
  }
  /** H7：上次没收尾的轮。可反复跑，结果不变。 */
  async run(): Promise<void> {
    const { ledger } = this.state.options;
    const at = this.state.now().toISOString();
    const rows = (ledger.db.prepare("SELECT id,source,conv,via,started_at FROM turns WHERE status='running' ORDER BY rowid").all() as { id: string; source: TurnSource; conv: string | null; via: string; started_at: string }[]);
    const running = ledger.db.prepare("SELECT 1 FROM turns WHERE id=? AND status='running'");
    // 清单叫醒那一轮被打断、这一步还没判：叫醒放回去，pump 再叫一次；判过的不再叫。
    const rewake = ledger.db.prepare("UPDATE inbound SET processed=0,turn_id=NULL WHERE turn_id=? AND source='plan' AND EXISTS (SELECT 1 FROM plan_steps s WHERE s.status='judging' AND s.ticket_id=inbound.ticket_id)");
    // 大脑说汇报、专岗到岗那一轮被打断，还没说出口：放回去，pump 再说一次，不能丢。
    const rereport = ledger.db.prepare("UPDATE inbound SET processed=0,turn_id=NULL WHERE turn_id=? AND source IN ('report','opener')");
    // 清单里专岗在做的那一步、在答的那句问话、主人刚说的话、到点的定时和元交给专岗的活：放回去接着做，做过的工具照回执跳过。
    // 主人的话留着轮号：重开时靠它认出不是新来的，回执才接着算数。
    const redo = ledger.db.prepare("UPDATE inbound SET processed=0,turn_id=CASE WHEN source='chat' THEN turn_id END WHERE turn_id=?");
    for (const row of rows) {
      // 定时器、看板来话可能已经用这个轮号开了新的一轮，启动时有，等前面那条措辞时也有：本进程在跑的、已经收了的不是遗留。
      if (this.recovering.has(row.id) || !running.get(row.id) || [...this.state.turns.values()].some((t) => t.id === row.id)) continue;
      this.recovering.add(row.id);
      try {
        failRunningSteps(ledger, row.id, at);
        const inbound = ledger.db.prepare('SELECT * FROM inbound WHERE turn_id=? ORDER BY rowid').all(row.id) as Inbound[];
        const saved = this.state.savedReply(row.id);
        const chat = inbound.find((b) => b.source === 'chat');
        const schedule = inbound.find((b) => b.source === 'schedule');
        // bot 做交来的活那一轮：说完了的照常交回；没说完、又断得太久的告诉元断了。
        const assign = inbound.find((b) => b.source === 'assign');
        const report = inbound.find((b) => b.source === 'report');
        const ticketId = assign?.ticket_id ?? (report && reportWork(ledger, report)?.id);
        const past = replayStates<ReplayState>(ledger.db, row.id);
        const asked = ticketId ? past.findLast((s) => s.asked !== undefined) : undefined;
        const question: TicketEnd | undefined = asked?.asked === undefined ? undefined : { kind: 'question', text: asked.asked, peer: asked.peer };
        const hand = past.findLast((s) => s.hand)?.hand;
        const settle = (end: TicketEnd) => { if (ticketId) settleRun(ledger, ticketId, assign, question ?? end); };
        const files = (ledger.db.prepare('SELECT path FROM agent_files WHERE turn_id=? ORDER BY rowid').all(row.id) as { path: string }[]).map((f) => f.path);
        // 定时运行、主动一拍的记录只靠轮结束的通知收尾：遗留轮在这里补一次。
        const ended = (outcome: TurnOutcome, text: string | null) => {
          const end: TurnEnd = { turnId: row.id, source: row.source, via: isVia(row.via) ? row.via : 'web', outcome, scheduleName: schedule?.schedule_name ?? null, inboundIds: inbound.map((b) => b.id), text };
          for (const cb of this.state.endCbs) cb(end);
        };
        // 没经 publishReply 收尾的，活动日志在这里记。
        const closed = (outcome: TurnOutcome, text: string | null) => { this.publisher.background.activityLater(row.id, outcome, text); ended(outcome, text); };
        // 回复已入账（启动重放 reconcile 补的，或别的恢复先一步）：没走 publishReply 的交回在这里补上。
        const replied = () => {
          ledger.db.transaction(() => {
            if (saved) settle({ kind: 'result', text: saved.text, files, hand });
            endTurn(ledger, row.id, 'replied', at);
          })();
          closed('replied', saved?.text ?? null);
        };
        if (ledger.hasReply(row.id)) { replied(); continue; }
        if (!saved && ledger.db.prepare('SELECT 1 FROM brain_waits WHERE conv=?').get(row.conv ?? MAIN_CONV)) {
          ledger.db.transaction(() => {
            ledger.db.prepare("UPDATE inbound SET turn_id=NULL WHERE turn_id=? AND processed=0 AND source<>'chat'").run(row.id);
            endTurn(ledger, row.id, 'failed', at);
          })();
          closed('failed', null);
          continue;
        }
        const interrupt = saved ? null : row.source === 'chat' && chat ? { quote: chat.body }
          : row.source === 'schedule' && schedule ? { schedule: schedule.schedule_name ?? '' } : null;
        if (!saved && !question && ticketId && inRelay(ledger, ticketId)) {
          ledger.db.transaction(() => { redo.run(row.id); endTurn(ledger, row.id, 'interrupted', at); })();
          ended('interrupted', null);
          continue;
        }
        // 不叫 ended：定时、先做的运行记录留着，等重跑那次收。
        if (!saved && !question && (interrupt || assign) && this.state.now().getTime() - Date.parse(row.started_at) < REDO_MS) {
          ledger.db.transaction(() => { redo.run(row.id); endTurn(ledger, row.id, 'interrupted', at); })();
          continue;
        }
        if ((!saved && !interrupt) || !inbound.length) {
          ledger.db.transaction(() => {
            ledger.db.prepare('UPDATE inbound SET processed=1 WHERE turn_id=?').run(row.id);
            rewake.run(row.id);
            // 看工人结果那一轮没说完就重来；已经问了元的不重来，照问的收。
            if (assign || question) settle({ kind: 'failed', text: 'core 重启，这件活断了' });
            else rereport.run(row.id);
            endTurn(ledger, row.id, 'interrupted', at);
          })();
          closed('interrupted', null);
          continue;
        }
        const conv = row.conv ?? undefined;
        // 断得太久不再重跑的提醒，把主人的原文说出来；中途插进来的话没人答过，放回去另开一轮。
        const due = saved ? undefined : dueReminder(ledger, inbound);
        if (due) {
          this.state.logError('reminder_fallback', 'core 中断太久，不再重跑', { turn_id: row.id });
          ledger.db.prepare("UPDATE inbound SET turn_id=NULL WHERE turn_id=? AND source='chat'").run(row.id);
          const batch = inbound.filter((b) => b.source !== 'chat');
          const said = lateReminder(due, this.state.now(), this.state.options.config.timezone);
          this.publisher.publishReply({ turnId: row.id, text: said, inboundIds: batch.map((b) => b.id), threadId: batch[0]?.thread_id ?? 'thr-main', via: this.state.proactiveVia(conv), proactive: true, files, conv,
            relay: relayOf(ledger, { source: 'schedule', bot: conv === undefined ? undefined : botOfConv(ledger.db, conv), batch }) });
          ended('replied', said);
          continue;
        }
        // 先把这几句认下来再等措辞：不然这时来的新话会和它们并成同一轮，那句「被打断了」就占了新话回答的位置。轮还没收，崩在这里下次照样说。
        ledger.db.prepare('UPDATE inbound SET processed=1 WHERE turn_id=?').run(row.id);
        const text = saved ? saved.text : interrupt ? await this.state.voice({ prompt: interruptedPrompt(interrupt), fallback: interruptedText(interrupt), turnId: row.id }) : '';
        this.publisher.publishReply({ turnId: row.id, text, inboundIds: inbound.map((b) => b.id), threadId: inbound[0]?.thread_id ?? 'thr-main', via: this.state.proactiveVia(conv), proactive: true, files: saved ? files : [], status: saved ? 'replied' : 'interrupted', conv,
          relay: saved && relayOf(ledger, { source: row.source, bot: conv === undefined ? undefined : botOfConv(ledger.db, conv), batch: inbound }),
          also: () => { settle(saved ? { kind: 'result', text, files, hand } : { kind: 'failed', text: 'core 重启，这件活断了' }); } });
        rewake.run(row.id);
        ended(saved ? 'replied' : 'interrupted', text);
      } finally { this.recovering.delete(row.id); }
    }
  }
}
