// 终端聊天的纯函数：卡片、任务、收工怎么印成行，一行输入是什么动作。措辞和看板共用 @yuan/shared，动作照看板（apps/web 的 task-thread）。
import { describeApproval, inboxSentence, questionPills } from '@yuan/shared';
import type { BrainResponse, BrainView, InboxItem, PlanStepStatus, PlanView, TaskView, WaitView } from '@yuan/shared';

/** 一个动作要打的接口；nonce 有值时先取确认令牌再打：哪张卡，或者领令牌的接口。 */
export type Call = { method: 'GET' | 'POST'; path: string; body?: object; nonce?: { card_kind: string; card_id: string } | string };
/** 要带一个参数的动作：picks 是能选的几样，says 是要写一句话；逐行敲的那种把它们写在 label 的尖括号里。 */
export type Key = { key: string; label: string; call: (arg: string) => Call | null; picks?: { arg: string; label: string }[]; says?: true };
/** blocks：主人不处理就收不了工的卡（待你处理里的都是）；汇报下面的验收不算。 */
export type Card = { ref: string; title: string; detail: string[]; keys: Key[]; answer?: (text: string) => Call; blocks: boolean };

const RECOVERY_KEYS = { accept: 'y', abandon: 'x' } as const;

/** 待你处理的一张卡；渠道卡看板放在渠道那一行，这里同样不列。 */
export function inboxCard(item: InboxItem, workerName = (id: string) => id): Card | null {
  if (item.ref_id?.startsWith('channel:')) return null;
  if (item.wait) return waitCard(item.id, item.wait);
  const at = (path: string) => `/api/inbox/${item.id}${path}`;
  const answer = (text: string): Call => ({ method: 'POST', path: at('/answer'), body: { text } });
  const resolve: Key = { key: 'd', label: '已处理', call: () => ({ method: 'POST', path: at('/resolve'), body: {} }) };
  const title = `${item.context?.task_title ?? '未关联任务'} · ${inboxSentence(item, workerName)}`;
  const card = (detail: string[], keys: Key[], extra: Partial<Card> = {}): Card => ({ ref: item.id, title, detail, keys, blocks: true, ...extra });
  if (item.kind === 'question' && !item.quota) {
    return card([], [...questionPills(item).map((pill, i) => ({ key: String(i + 1), label: pill, call: () => answer(pill) })), resolve], { answer });
  }
  if (item.quota) {
    const workers = item.quota.workers;
    const keys: Key[] = [{ key: 'w', label: '等待', call: () => ({ method: 'POST', path: at('/quota'), body: { choice: 'wait' } }) }];
    if (workers.length === 1) keys.push({ key: 's', label: `换给 ${workerName(workers[0] as string)}`, call: () => ({ method: 'POST', path: at('/quota'), body: { choice: 'switch', worker: workers[0] } }) });
    if (workers.length > 1) keys.push({ key: 's', label: `换工人 <${workers.join('|')}>`, picks: workers.map(w => ({ arg: w, label: `换给 ${workerName(w)}` })), call: (arg) => workers.includes(arg) ? { method: 'POST', path: at('/quota'), body: { choice: 'switch', worker: arg } } : null });
    return card([], keys);
  }
  if (item.recovery) {
    const recovery = item.recovery;
    return card([], recovery.actions.map((action): Key => ({ key: RECOVERY_KEYS[action.id], label: action.label, call: () => action.id === 'accept'
      ? { method: 'POST', path: `/api/privileged/tasks/${recovery.ticket_id}/accepted`, body: {}, nonce: { card_kind: 'accepted', card_id: recovery.ticket_id } }
      : { method: 'POST', path: `/api/privileged/inbox/${item.id}/abandon`, body: {}, nonce: { card_kind: 'inbox_abandon', card_id: item.id } } })));
  }
  if (item.kind === 'approval') {
    const approval = item.approval;
    if (!approval) return card([], [{ key: 'r', label: '拒绝', call: () => ({ method: 'POST', path: at('/resolve'), body: {} }) }]);
    const { scope, attempted } = describeApproval(item);
    const decide = (kind: 'approve' | 'reject') => (): Call => ({ method: 'POST', path: `/api/privileged/approvals/${approval.id}/${kind}`, body: {}, nonce: { card_kind: `approval_${kind}`, card_id: approval.id } });
    return card([...(scope ? [scope] : []), ...(attempted === false ? ['工人还没动手，先来问你'] : [])],
      [...(item.approvable ? [{ key: 'a', label: '批准', call: decide('approve') }] : []), { key: 'r', label: '拒绝', call: decide('reject') }]);
  }
  const retry: Key = { key: 'r', label: '重试', call: () => ({ method: 'POST', path: at('/retry'), body: {} }) };
  return card([], item.retryable ? [retry, resolve] : [resolve]);
}

/** 元在等主人回话的事：回话直接跟元说，卡上只有看板那两个动作。 */
export function waitCard(ref: string, wait: WaitView): Card {
  const to = (what: 'later' | 'drop') => (): Call => ({ method: 'POST', path: `/api/waits/${wait.id}/${what}`, body: {} });
  return { ref, title: wait.title, detail: [wait.missing], keys: [{ key: 'l', label: '先放着', call: to('later') }, { key: 'x', label: '不做了', call: to('drop') }], blocks: true };
}

/** 汇报里做完了、等你验收的那张票；质疑是把话挂到这张票的线索上发给元。 */
export function verdictCard(ticket: { id: string; title: string }): Card {
  return {
    ref: `verdict:${ticket.id}`, title: `${ticket.title} · 待你确认`, detail: [], blocks: false,
    keys: [
      { key: 'y', label: '验收', call: () => ({ method: 'POST', path: `/api/privileged/tasks/${ticket.id}/accepted`, body: {}, nonce: { card_kind: 'accepted', card_id: ticket.id } }) },
      { key: 'q', label: '质疑 <话>', says: true, call: (text) => text.trim() ? { method: 'POST', path: '/api/messages', body: { text: text.trim(), thread_id: `thr-${ticket.id}` } } : null },
    ],
  };
}

/** 看板任务栏的「待验收」：做完了、没验收、没丢分支、没被后面一单拿去接着用。 */
export const awaitingAcceptance = (t: TaskView): boolean =>
  t.ticket_status === 'ended' && (t.outcome === 'done' || t.outcome === 'end') && t.accepted_at === null && t.branch_discarded_at === null && t.used_by === undefined;

export type Paint = (tone: 'dim' | 'num' | 'bad' | 'name', text: string) => string;
export const paint = (color: boolean): Paint => (tone, text) => color ? `\x1b[${{ dim: '2', num: '36', bad: '31', name: '1' }[tone]}m${text}\x1b[0m` : text;

export function cardLines(n: number, card: Card, p: Paint): string[] {
  const keys = [...card.keys.map(k => `${k.key} ${k.label}`), ...(card.answer ? ['<话> 回答'] : [])];
  return [`${p('num', `[${n}]`)} ${card.title}`, ...card.detail.map(d => `    ${d}`), `    ${p('dim', keys.join(' · '))}`];
}

export const bareLabel = (key: Key): string => key.label.replace(/ <.*>$/, '');

export type Action = { label: string; call: Call } | { label: string; says: (text: string) => Call | null };
/** 选着点的界面用：每个动作一行，要挑一样的按能挑的摊开，要写话的另给。 */
export function cardActions(card: Card): Action[] {
  return card.keys.flatMap((key): Action[] => {
    if (key.says) return [{ label: bareLabel(key), says: key.call }];
    return (key.picks ?? [{ arg: '', label: key.label }]).flatMap(({ arg, label }) => { const call = key.call(arg); return call ? [{ label, call }] : []; });
  });
}

export type Input =
  | { kind: 'none' } | { kind: 'quit' } | { kind: 'say'; text: string }
  | { kind: 'act'; n: number; label: string; call: Call }
  | { kind: 'keys'; n: number } | { kind: 'closed'; n: number };

/** 卡号开头的是对那张卡的动作；号码不认识的整行发给元。 */
export function parseLine(line: string, open: ReadonlyMap<number, Card>, used: number): Input {
  const text = line.trim();
  if (text === '') return { kind: 'none' };
  if (text === '/quit') return { kind: 'quit' };
  const m = /^(\d+)(?:\s+([\s\S]*))?$/.exec(text);
  const n = Number(m?.[1]);
  if (!m || n < 1 || n > used) return { kind: 'say', text };
  const card = open.get(n);
  if (!card) return { kind: 'closed', n };
  const rest = (m[2] ?? '').trim();
  if (rest === '') return { kind: 'keys', n };
  const [word = ''] = rest.split(/\s+/);
  const key = card.keys.find(k => k.key === word);
  if (key) {
    const call = key.call(rest.slice(word.length).trim());
    return call ? { kind: 'act', n, label: bareLabel(key), call } : { kind: 'keys', n };
  }
  return card.answer ? { kind: 'act', n, label: '回答', call: card.answer(rest) } : { kind: 'keys', n };
}

export type Phase = 'queued' | 'running' | 'waiting' | 'ended';
export const phaseOf = (t: TaskView): Phase => t.ticket_status === 'ended' ? 'ended' : t.ticket_status === 'waiting_user' ? 'waiting' : t.status === 'running' ? 'running' : 'queued';
export const wordingOf = (t: TaskView): string => t.wording.confirmed ?? t.wording.delivered ?? t.wording.recorded;

/** 一个任务从上一拍到这一拍该印的行：派给谁、开工、等你、结局。 */
export function taskLines(prev: Phase | undefined, t: TaskView, workerName = (id: string) => id): string[] {
  const now = phaseOf(t);
  // 开头那一页里没有的旧票，收下或丢分支时才推过来：不当新派的报。
  if (prev === undefined && (t.accepted_at || t.branch_discarded_at)) return [];
  const lines = prev === undefined ? [`派给 ${workerName(t.worker)}：${t.title}`] : [];
  if (now !== prev && now !== 'queued') lines.push(`${t.title} · ${now === 'running' ? '开工' : wordingOf(t)}`);
  return lines;
}

export function doneLine(ms: number, cards: number, tasks: { title: string; wording: string }[]): string {
  return ['收工', `${(ms / 1000).toFixed(1)} 秒`, `出过 ${cards} 张卡`, ...tasks.map(t => `${t.title} ${t.wording}`)].join(' · ');
}

const STEP_MARK = { passed: '✓', running: '…', judging: '…', pending: '·', stopped: '✗', dropped: '' } as const;
const PLAN_END = { active: '', done: ' · 做完了', stopped: ' · 停了' } as const;
export type PlanRow = { status: PlanStepStatus; title: string; who: string; /** 等哪几步，或者为什么停了。 */ why: string };
/** 一张清单要给人看的几样：过了几步、怎么收的场、每步谁做、等谁。 */
export function planRows(plan: PlanView, workerName: (id: string) => string = id => id): { passed: number; end: string; rows: PlanRow[] } {
  const steps = plan.steps.filter(s => s.status !== 'dropped');
  const title = new Map(steps.map(s => [s.key, s.title]));
  return { passed: steps.filter(s => s.status === 'passed').length, end: plan.stop_reason === 'cancelled' ? ' · 取消了' : PLAN_END[plan.status], rows: steps.map(s => {
    const waits = s.status === 'pending' ? s.after.filter(k => steps.some(o => o.key === k && o.status !== 'passed')).map(k => title.get(k) ?? k) : [];
    return { status: s.status, title: s.title, who: [s.bot?.name ?? (s.worker && workerName(s.worker)), s.model, s.effort].filter(Boolean).join(' · '),
      why: waits.length ? `等 ${waits.join('、')}` : s.status === 'stopped' ? s.note ?? '' : '' };
  }) };
}
/** 一张清单印成几行：头一行标题和过了几步，下面每步一行；等着的写等谁。 */
export function planLines(plan: PlanView): string[] {
  const { passed, end, rows } = planRows(plan);
  return [`· 清单「${plan.title}」 ${passed}/${rows.length}${end}`, ...rows.map(r => `    ${STEP_MARK[r.status]} ${r.title}${r.who ? `（${r.who}）` : ''}${r.why ? ` — ${r.why}` : ''}`)];
}

/** 这会儿的大脑：哪家、什么型号、什么档位；用不了的写为什么。和看板「模型」页那行同一个取法。 */
export function brainWords(r: BrainResponse): string[] {
  const first = r.brains.find(b => b.id === r.chain[0]);
  if (!first) return ['未设置'];
  if (first.unavailable) return [first.label, first.unavailable.reason];
  return pickWords(first, first.brain_pick ?? first.pick);
}
function pickWords(b: BrainView, using: { model: string; effort: string | null } | undefined): string[] {
  const words = [b.label, b.models.find(m => m.id === using?.model)?.label ?? using?.model, using?.effort];
  return [...new Set(words.filter((w): w is string => Boolean(w)))];
}
/** 某一家当工人、当直连对话、当 bot 大脑时用的：没单独挑过型号就是它在模型页的默认。没有这一家返回 null。 */
export function houseWords(r: BrainResponse, id: string, pick: { model: string | null; effort: string | null } = { model: null, effort: null }): string[] | null {
  const b = r.brains.find(x => x.id === id);
  if (!b) return null;
  return pickWords(b, pick.model === null ? b.pick && { ...b.pick, effort: pick.effort ?? b.pick.effort } : { model: pick.model, effort: pick.effort ?? b.models.find(m => m.id === pick.model)?.defaultEffort ?? null });
}
