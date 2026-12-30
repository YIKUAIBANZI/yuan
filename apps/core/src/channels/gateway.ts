import { MAIN_CONV, type Approval, type CoreEvent } from '@yuan/shared';
import { acceptInput, answerByCode, replyByCode } from '../agent/input.ts';
import type { DispatchMessageInput, DispatchOutcome } from '../commands/dispatch.ts';
import { runningTurnId } from '../agent/turns.ts';
import { gatewayPrompt } from '../agent/voice.ts';
import { recordAttention, ticketEpisode, turnEpisode } from '../episodes/episodes.ts';
import { tasksRunning } from '../agent/status.ts';
import type { YuanApi } from '../agent/types.ts';
import { permitVerb, type BrainPermits } from '../agent/brain/permits.ts';
import { decideApproval, expired } from '../ledger/approval-decide.ts';
import type { Ledger } from '../ledger/db.ts';
import type { MemoryWriter } from '../memory/writer.ts';
import { alreadyText, approvalVerb, BOUND_TEXT, decidedText, expiredText, idleText, NOTHING_PENDING, severalText, unknownCodeText } from './approval-text.ts';
import type { Binding, ChannelManager } from './manager.ts';
import { isAudio, type Transcribe } from './transcribe.ts';
import type { Incoming } from './types.ts';

export type GatewayDeps = {
  ledger: Ledger; writer: MemoryWriter; yuan: YuanApi; emit: (e: CoreEvent) => void; manager: ChannelManager;
  /** 聊天里批/拒落了账：推任务、推「需要你」、叫醒 outbox。 */
  onDecided: (ticketId: string) => void;
  permits?: BrainPermits;
  /** 统一命令与路由分发器（/ 命令与 @ 指派）；测试不传时直进 acceptInput。 */
  dispatch?: (input: DispatchMessageInput) => Promise<DispatchOutcome>;
  /** 语音条转字；不传就只挂文件。 */
  transcribe?: Transcribe;
};

const DECIDE = /^\s*(批|拒)\s*([A-Za-z]\d)?\s*$/;

/** 渠道进来的那条线（sink.receive）。resolve 时这条话已经落盘，适配器才去确认平台、推进游标。 */
export function createGateway(d: GatewayDeps): (msg: Incoming) => Promise<void> {
  const { ledger, manager } = d;
  const db = ledger.db;
  // 正在处理的平台消息号：查重和落盘之间隔着转写的 await，同号并发重推靠它挡掉。core 只有一个进程，内存里记就够。
  const landing = new Set<string>();
  // 前面收到的话全落完盘才轮到后面的：语音转写慢，后打的字先到也得等它。
  let tail: Promise<void> = Promise.resolve();
  return async (msg) => {
    const via = msg.channel;
    const binding = manager.binding(via);
    if (!binding) {
      const adapter = manager.adapter(via);
      if (adapter?.binding !== 'code' || msg.text.trim() !== manager.bindCode(via)) return;
      const to = { chatId: msg.chatId, ...(msg.contextToken && { contextToken: msg.contextToken }) };
      manager.bind(via, { id: msg.sender, label: msg.senderLabel, ...to });
      // 绑定回执直发，不进对话：这时还没有主人，这句话不算主人说的。
      const bound = d.yuan.voice ? await d.yuan.voice({ prompt: gatewayPrompt({ userText: '发来绑定码', fact: BOUND_TEXT }), fallback: BOUND_TEXT }) : BOUND_TEXT;
      await adapter.send(to, { kind: 'text', text: bound });
      return;
    }
    if (msg.sender !== binding.owner_id) return;
    const key = `${via}:${msg.platformMsgId}`;
    if (landing.has(key) || db.prepare('SELECT 1 FROM inbound WHERE via=? AND platform_msg_id=?').get(via, msg.platformMsgId)) return;
    landing.add(key);
    // 没落成盘就放开，适配器重推时还能再来一次。
    const turn = Promise.all([hear(msg), tail]);
    tail = turn.then(() => {});
    try { await land(msg, binding, (await turn)[0]); } finally { landing.delete(key); }
  };

  // 语音条先在本机转成字，写在原话位置；文件行照留，元要原声还能找到。转写要零点几秒，期间平台不推进，重推靠上面去重。
  // 转不了也回一句，从不抛：后面的话排着队等它。
  async function hear(msg: Incoming): Promise<string[]> {
    const transcribe = d.transcribe;
    return transcribe ? Promise.all(msg.files.filter(isAudio).map(path => transcribe(path).then(
      said => said ? `[语音] ${said}` : '[语音，没听出字]',
      (error: unknown) => `[语音没转成字：${error instanceof Error ? error.message : String(error)}]`))) : [];
  }

  /** 到落盘为止不能有 await：排好的先后靠它一口气做完。 */
  async function land(msg: Incoming, binding: Binding, heard: string[]): Promise<void> {
    const via = msg.channel;
    // 适配器给空话的语音条填了「[语音]」占位，转出字后就不要它了。
    const said = heard.length && msg.text.trim() === '[语音]' ? '' : msg.text;
    const text = [said, ...heard].filter(Boolean).join('\n');
    const files = msg.files.length ? { files: msg.files } : {};
    db.prepare('UPDATE channel_bindings SET chat_id=?,context_token=?,last_at=? WHERE channel=?')
      .run(msg.chatId, msg.contextToken ?? binding.context_token, new Date().toISOString(), via);
    // 微信要主人先开口：开过口了，看板上那句提示收掉。
    manager.refresh(via);

    const decide = DECIDE.exec(msg.text);
    if (decide && !msg.files.length) {
      let answer!: { reply: string; ticketId: string | null; keep?: string[] };
      let user!: ReturnType<typeof answerByCode>['user'];
      let episodeId: string | null = null;
      db.transaction(() => {
        answer = decideByCode(ledger, d.permits, via, decide[1] === '批' ? 'approve' : 'reject', decide[2]?.toUpperCase());
        // 批的是工人的卡就算那个任务那件事；前台的卡挂在正在跑的那一轮上。
        episodeId = (answer.ticketId ? ticketEpisode(ledger, answer.ticketId) : null) ?? turnEpisode(ledger, runningTurnId(ledger, MAIN_CONV));
        user = answerByCode(d, { via, text, platformMsgId: msg.platformMsgId, reply: null, episodeId }).user;
        recordAttention(ledger, { episodeId, kind: 'confirm', units: 1, via, ref: user.event_id, at: user.recorded_at });
      })();
      if (answer.ticketId) d.onDecided(answer.ticketId);
      const reply = d.yuan.voice ? await d.yuan.voice({
        prompt: gatewayPrompt({ userText: msg.text, fact: answer.reply, ...(answer.keep?.length && { keep: answer.keep }) }),
        fallback: answer.reply, ...(answer.keep?.length && { mustKeep: answer.keep }), turnId: `turn-${user.event_id}`, episodeId,
      }) : answer.reply;
      replyByCode(d, { user, via, reply });
      return;
    }
    if (msg.text.trim() === '停' && !msg.files.length) {
      const running = d.yuan.agentStatus().turn_id !== null;
      const episodeId = turnEpisode(ledger, runningTurnId(ledger, MAIN_CONV));
      const user = answerByCode(d, { via, text, platformMsgId: msg.platformMsgId, reply: null, episodeId }).user;
      if (running) { void d.yuan.stop(via); return; }
      const fact = idleText(tasksRunning(ledger));
      const reply = d.yuan.voice ? await d.yuan.voice({ prompt: gatewayPrompt({ userText: msg.text, fact }), fallback: fact, turnId: `turn-${user.event_id}`, episodeId }) : fact;
      replyByCode(d, { user, via, reply });
      return;
    }
    if (d.dispatch) {
      const outcome = await d.dispatch({ via, text, platformMsgId: msg.platformMsgId, ...files });
      if (!outcome.ok) answerByCode(d, { via, text, platformMsgId: msg.platformMsgId, ...files, reply: outcome.error });
      return;
    }
    acceptInput(d, { source: 'chat', via, text, platformMsgId: msg.platformMsgId, ...files });
  }
}

type Coded = Approval & { short_code: string };
type Pending = Coded & { title: string };

function decideByCode(ledger: Ledger, permits: BrainPermits | undefined, via: string, decision: 'approve' | 'reject', code: string | undefined): { reply: string; ticketId: string | null; keep?: string[] } {
  const db = ledger.db;
  const pending = (db.prepare("SELECT a.*,t.title FROM approvals a JOIN tickets t ON t.id=a.ticket_id WHERE a.status='pending' AND a.short_code IS NOT NULL ORDER BY a.rowid").all() as Pending[])
    .filter(a => !expired(ledger, a));
  // 前台大脑的卡和工人的卡共用短码池；前台的卡挂在正在跑的这一轮上，最急，先认。
  const permitsPending = permits?.pending() ?? [];
  const permit = code === undefined ? (permitsPending.length === 1 && !pending.length ? permitsPending[0] : undefined) : permits?.byCode(code);
  // 码会复用：前台那张已经结束、同码有工人的卡在等，批的是工人那张。
  if (permit && permits && (permit.status === 'pending' || !pending.some(a => a.short_code === code))) {
    if (permit.status !== 'pending') return { reply: permit.status === 'expired' ? `${permit.short_code} 过期了，那一轮已经不在等了。` : alreadyText(permit.short_code, permit.status), ticketId: null, keep: [permit.short_code] };
    const ticketId = permits.task(permit.id)?.id ?? null;
    const done = permits.decide(permit.id, decision, `chat:${via}`);
    return { reply: done ? decidedText(permit.short_code, decision, '') : `${permit.short_code} 过期了，那一轮已经不在等了。`, ticketId, keep: [permit.short_code] };
  }
  let target: Coded | undefined;
  if (code === undefined) {
    const [only, ...more] = pending;
    if (!only && !permitsPending.length) return { reply: NOTHING_PENDING, ticketId: null };
    if (!only || more.length || permitsPending.length) {
      const items = [
        ...permitsPending.map(p => ({ code: p.short_code, verb: permitVerb(p.tool), title: permits?.task(p.id)?.title ?? '前台' })),
        ...pending.map(a => ({ code: a.short_code, verb: approvalVerb(a), title: a.title })),
      ];
      return { reply: severalText(items), ticketId: null, keep: items.map(i => i.code) };
    }
    target = only;
  } else {
    target = db.prepare('SELECT * FROM approvals WHERE short_code=? ORDER BY rowid DESC LIMIT 1').get(code) as Coded | undefined;
    if (!target) {
      const codes = [...permitsPending.map(p => p.short_code), ...pending.map(a => a.short_code)];
      return { reply: unknownCodeText(code, codes), ticketId: null, keep: [code, ...codes] };
    }
  }
  const shown = target.short_code;
  if (expired(ledger, target)) return { reply: expiredText(shown), ticketId: null, keep: [shown] };
  const result = decideApproval(ledger, target.id, decision, `chat:${via}`);
  if (result.ok) return { reply: decidedText(shown, decision, approvalVerb(target)), ticketId: result.ticketId, keep: [shown] };
  if (result.reason === 'expired') return { reply: expiredText(shown), ticketId: null, keep: [shown] };
  if (result.reason === 'not_pending') return { reply: alreadyText(shown, target.status), ticketId: null, keep: [shown] };
  // 有短码的都批得了；走到这里是执行器后来没了，按过期说。
  return { reply: expiredText(shown), ticketId: null, keep: [shown] };
}
