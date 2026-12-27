import { isVia, MAIN_CONV } from '@yuan/shared';
import type { Via } from '@yuan/shared';
import { recordMention } from '../../recents/review.ts';
import { markAsked } from '../../recents/store.ts';
import { taskFileEffects } from '../../workers/task-dir.ts';
import { triedRoutine } from '../../bots/routines.ts';
import { settleAssign, settleByReport, workersPending, type TicketEnd } from '../../bots/assign.ts';
import { channelSend, endTurn } from '../turns.ts';
import type { TurnEnd, TurnOutcome } from '../types.ts';
import { BRAIN_WAIT_NOTICE, NO_CONNECTION, STOPPED_TEXT } from './failures.ts';
import { lastChat, relayOf, type Pin, type Result, type Turn } from './turn.ts';
import type { Publisher } from './publish.ts';
import { relayMoved } from './toolbox.ts';

/** 一轮怎么收：说了、没出声、失败、被停。同步做完，中间不让出。 */
export function finish(publisher: Publisher, turn: Turn, result: Result): TurnOutcome {
  const { state } = publisher;
  const { ledger, emit } = state.options;
  const consumed = turn.batch.filter((b) => turn.consumed.has(b.id));
  const aborted = turn.abort.signal.aborted;
  const target = aborted ? undefined : lastChat(turn);
  // 主人说了话的轮不沉默：没话说也没点表情，就在他最后那句上点 👍。
  const pins: Pin[] = aborted ? [] : result.pins?.length ? result.pins : result.kind === 'silent' && target ? [{ emoji: '👍', to: target.id }] : [];
  const kind: TurnOutcome = aborted ? 'stopped' : pins.length ? 'replied' : result.kind;
  // 没留下话时最后一个表情走回复那条路，其余的另外各落一条。
  const main = kind === 'replied' && !result.text ? pins.at(-1) : undefined;
  const pinVia = (to: string): Via => { const via = turn.batch.find((b) => b.id === to)?.via; return isVia(via) ? via : 'web'; };
  const at = state.now().toISOString();
  const ids = consumed.map((b) => b.id);
  // 没进模型的插话放回去，下一轮拿走。
  const reset = ledger.db.prepare('UPDATE inbound SET turn_id=NULL WHERE id=?');
  for (const b of turn.batch) if (!turn.consumed.has(b.id)) reset.run(b.id);
  let via = turn.via; let text: string | null = null;
  const relay = relayOf(state.options.ledger, turn);
  const ticket = turn.ticket;
  const assign = turn.batch.find((b) => b.source === 'assign');
  // bot 问过元就交回问题；被停、失败了照实说。
  // 派了工人、说完话的，等工人的汇报出来再交回（publishReply 里收）。
  const settle = (end: TicketEnd, ask = true) => () => {
    if (!ticket || !assign) return;
    if (ask && ticket.asked !== undefined) settleAssign(ledger, assign, { kind: 'question', text: ticket.asked, peer: ticket.peer });
    else if (end.kind !== 'result' || !workersPending(ledger, ticket.id)) settleAssign(ledger, assign, end);
  };
  if (kind === 'stopped') {
    via = turn.stopVia ?? 'web';
    text = STOPPED_TEXT;
    let settled: string[] = [];
    // 账现在就结清，那句话晚点再说：崩在中间最多少一句话，停掉的不会重跑。
    ledger.db.transaction(() => {
      ledger.db.prepare('UPDATE inbound SET processed=1 WHERE turn_id=?').run(turn.id);
      ledger.enqueue(taskFileEffects(ledger, ids, turn.id));
      settle({ kind: 'failed', text: '主人停了这一轮' }, false)();
      settled = settleByReport(ledger, ids, STOPPED_TEXT, turn.files);
      endTurn(ledger, turn.id, 'stopped', at);
    })();
    for (const id of settled) state.options.taskUpdated?.(id);
    if (settled.length) queueMicrotask(() => publisher.kick());
    emit({ type: 'chat.done', data: { turn_id: turn.id, event_id: null, text: '', ok: true, stopped: true, ...(turn.conv !== undefined && { conv: turn.conv }) } });
    publisher.sayStopped(turn, ids, via);
  } else if (kind === 'replied') {
    const proactive = turn.source !== 'chat';
    via = main ? pinVia(main.to) : proactive ? state.proactiveVia(turn.conv) : turn.via;
    const said = main?.emoji ?? result.text;
    // 一次性提醒晚到时，定时器在 inbound 上留了一句「晚了多久」，接在元的话后面。
    const suffix = turn.source === 'schedule' ? ids.map((id) => ledger.db.prepare('SELECT reply_suffix FROM inbound WHERE id=?').get(id) as { reply_suffix: string | null } | undefined).find((r) => r?.reply_suffix)?.reply_suffix : null;
    const reply = suffix ? `${said}\n${suffix}` : said;
    text = reply;
    publisher.publishReply({ turnId: turn.id, text, inboundIds: ids, threadId: turn.threadId, via, proactive, files: turn.files, hand: turn.hand, status: kind, ...(result.brain && { brain: result.brain }), ...(main && { reactionTo: main.to }),
      pins: pins.filter((p) => p !== main).map((p) => ({ ...p, via: pinVia(p.to) })), ...(result.splits && { splits: result.splits }), conv: turn.conv, bot: turn.made, proposal: turn.proposed, routine: turn.routine ?? triedRoutine(ledger.db, ids), card: turn.card, opened: turn.opened,
      ...(relay && { relay }),
      also: () => {
        if (!main && turn.source === 'schedule' && !turn.conv &&
            ledger.db.prepare("SELECT 1 FROM schedule_runs WHERE turn_id=? AND schedule_id IN ('sch-morning','sch-evening')").get(turn.id))
          recordMention(ledger, state.options.config.timezone, state.now());
        if (!main) for (const id of turn.askedRecents) markAsked(ledger, id, state.now());
        settle({ kind: 'result', text: reply, files: turn.files, hand: turn.hand })();
      } });
    // 只回表情（含 NO_REPLY 换成的 👍）不算回了话，不补记。
    const owner = consumed.filter((b) => b.source === 'chat').map((b) => ({ id: b.id, text: b.body }));
    if (!main && owner.length) publisher.background.fillLater(owner, text);
  } else if (kind === 'silent') {
    ledger.db.transaction(() => {
      ledger.db.prepare('UPDATE inbound SET processed=1 WHERE turn_id=?').run(turn.id);
      // 元不出声也不能把 Banz 要的文件吞掉。
      ledger.enqueue(taskFileEffects(ledger, ids, turn.id));
      settle({ kind: 'failed', text: '它没交回任何话' })();
      endTurn(ledger, turn.id, 'silent', at);
    })();
    emit({ type: 'chat.done', data: { turn_id: turn.id, event_id: null, text: '', ok: true, ...(turn.conv !== undefined && { conv: turn.conv }) } });
  } else {
    state.fail(turn.id, result.text, turn.conv);
    if (turn.source !== 'chat') via = relay?.via ?? state.proactiveVia(turn.conv);
    // 失败也直说：渠道那头要知道这句没回成。
    const prefix = `fail:${turn.id}:`;
    ledger.db.transaction(() => {
      if (result.waitForBrain && turn.source === 'chat') {
        const conv = turn.conv ?? MAIN_CONV;
        if (!ledger.db.prepare('SELECT 1 FROM brain_waits WHERE conv=?').get(conv)) {
          const noticeId = `${prefix}1`;
          ledger.db.prepare('INSERT INTO brain_waits(conv,notice_id) VALUES (?,?)').run(conv, noticeId);
          ledger.enqueue(channelSend(via, noticeId, { text: result.text === NO_CONNECTION ? BRAIN_WAIT_NOTICE : result.text, files: [], proactive: false, turn_id: turn.id }));
        }
      } else {
        const n = (ledger.db.prepare('SELECT COUNT(*) n FROM effects WHERE substr(op_id,1,?)=?').get(prefix.length, prefix) as { n: number }).n;
        ledger.enqueue(channelSend(via, `${prefix}${n + 1}`, { text: relay ? `${relay.bot.name}：${result.text}` : result.text, files: [], proactive: turn.source !== 'chat', turn_id: turn.id }));
      }
      // 交来的活没做成就交回元，不留着等下一句话重试。
      if (ticket) { ledger.db.prepare('UPDATE inbound SET processed=1 WHERE turn_id=?').run(turn.id); settle({ kind: 'failed', text: result.text }, false)(); }
      endTurn(ledger, turn.id, 'failed', at);
    })();
  }
  if (!state.pendingOf(turn.conv).some((p) => p.source === 'chat')) ledger.db.prepare('DELETE FROM brain_waits WHERE conv=?').run(turn.conv ?? MAIN_CONV);
  if (ticket) {
    const asker = assign && (JSON.parse(assign.body) as { asker?: string }).asker;
    for (const id of asker ? [ticket.id, asker] : [ticket.id]) { state.options.taskUpdated?.(id); relayMoved(state, id); }
    queueMicrotask(() => publisher.kick());
  }
  // 这一轮里建的 bot 等到现在才开口；之前没答成的到岗也趁这时再来一次。
  if (turn.source !== 'opener' && kind !== 'failed' && ledger.db.prepare("SELECT 1 FROM inbound WHERE source='opener' AND processed=0").get()) queueMicrotask(() => publisher.kick());
  // 说了话的那种 publishReply 已经记过。
  if (kind !== 'replied') publisher.background.activityLater(turn.id, kind, kind === 'failed' ? result.text : null);
  const end: TurnEnd = { turnId: turn.id, source: turn.source, via, outcome: kind, scheduleName: turn.scheduleName, inboundIds: ids, text };
  for (const cb of state.endCbs) cb(end);
  return kind;
}
