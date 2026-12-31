import type { InboxItem, StatusSaid, TaskView } from '@yuan/shared';
import { inboxActionLabel, QUOTA_OUT, STATUS_SAYS, STUCK_SAID } from '@yuan/shared';
import { awaitingDone } from './ui-state.ts';

/**
 * 结论句（Banz 11-08 c）：主流折叠行和元的汇报句是同一句，都从 conclusionText 出。
 * 括号里的解释、"；"后面的补充都是依据，只进可展开的那一层，不进结论句。
 */
export type Conclusion =
  | { kind: 'open' | 'running' | 'stopping' | 'delegating' | 'awaiting' | 'done' | 'failed' | 'cancelled' | 'ended' | 'closed' | 'unknown' | 'credentials' | 'blocked' | 'accepted' | 'discarded' | 'used' | 'paused' | 'pausing' | 'switching' }
  // core 的"卡在 X，等你处理"和"等你处理 X"对 Banz 是一回事：等你批准 X。
  | { kind: 'approval'; actions: string[] }
  // 卡在哪、额度几点恢复只在原话里，照说。
  | { kind: 'quota' | 'stuck'; message: string };

export function conclusionText(c: Conclusion): string {
  switch (c.kind) {
    case 'open': return '等待开工';
    case 'running': return '执行中';
    case 'stopping': return '正在停止';
    case 'delegating': return '工人提了问题，元正在处理';
    // 第 233 条：等你验收的票和线程头同一个词；"完成了/没核实"这类事实只在结果卡。
    case 'awaiting': return '已交付';
    case 'done': return '已完成';
    case 'failed': return '未完成';
    case 'cancelled': return '已停止';
    case 'ended': return '已结束，未核实';
    case 'closed': return '已结束';
    case 'unknown': return '工人状态未知';
    case 'credentials': return '需要授权凭据';
    case 'blocked': return '任务受阻，待处理';
    case 'accepted': return '已完成';
    case 'discarded': return '分支已丢弃';
    case 'used': return '并入下一步';
    case 'paused': return '已暂停';
    case 'pausing': return '正在暂停';
    case 'switching': return '正在更换工人';
    case 'approval': return `待批准${c.actions.map(a => inboxActionLabel(a) ?? a).join('、')}`;
    case 'quota': case 'stuck': return c.message;
  }
}

/**
 * 从看板状态推结论（折叠行用）。判定顺序逐条对齐 core reports.ts 的 statusWithoutDecisions，只是不带括号解释：
 * 主人按的暂停最先，更换工人也是先停下，和右栏一样说在更换；额度/代答只在等你处理时算；停止请求优先；审批不看工单状态——工人还在跑时也可能有待批的审批。
 */
export function conclusionOf(task: TaskView, items: readonly InboxItem[]): Conclusion {
  if (task.waiting_on === 'paused') return { kind: 'paused' };
  if (task.switching_to) return { kind: 'switching' };
  if (task.pausing) return { kind: 'pausing' };
  const waiting = task.ticket_status === 'waiting_user';
  if (waiting && task.worker_quota) return { kind: 'quota', message: task.worker_quota.message };
  if (waiting && task.delegations.some(d => d.status === 'pending')) return { kind: 'delegating' };
  if (task.status === 'stop_requested') return { kind: 'stopping' };
  const actions = [...new Set(items.filter(item => item.kind === 'approval').map(item => {
    const detail = item.approval?.detail;
    return detail !== null && typeof detail === 'object' && 'action' in detail && typeof detail.action === 'string' ? detail.action : null;
  }).filter((action): action is string => action !== null))];
  if (actions.length > 0) return { kind: 'approval', actions };
  // core 汇报不分"在问"和"受阻"（都是"核实或运行受阻"），折叠行跟着只说卡住了；问题原话在待你处理卡上。
  if (waiting) return { kind: 'blocked' };
  if (task.ticket_status === 'ended') {
    if (task.branch_discarded_at) return { kind: 'discarded' };
    if (task.accepted_at) return { kind: 'accepted' };
    // 后面一单拿它的产物接着做，不单独等验收，那一单验收时一起收。
    if (task.used_by) return { kind: 'used' };
    // 等不等主人验收和线程头用同一个判断；不等的两种：bot 的票元看过就算交了，清单里的随整单一起收。
    if (awaitingDone(task)) return { kind: 'awaiting' };
    if (task.outcome === 'done' || task.outcome === 'end') return { kind: task.bot ? 'done' : 'closed' };
    return { kind: task.outcome === 'failed' ? 'failed' : task.outcome === 'cancelled' ? 'cancelled' : 'ended' };
  }
  if (task.status === 'unknown') return { kind: 'unknown' };
  return { kind: task.ticket_status === 'open' ? 'open' : 'running' };
}

/** 把括号解释和"；"补充拆出来当依据。结果卡行也用它：括号里的话只在点开后出现。 */
export function splitEvidence(raw: string): { head: string; evidence: string[] } {
  // 停在核实的那句自己就用"；"分条，"等你处理"在句末：整句算结论，不能从中间切开。
  const stuck = STUCK_SAID.exec(raw)?.[0] ?? '';
  const [rest = '', ...tail] = raw.slice(stuck.length).split('；');
  const first = stuck + rest;
  const evidence: string[] = [];
  // 括号前是动作代号（push 等）时依据带上动作名，免得两个括号分不清各指哪个。
  const head = first.replace(/([a-z_]*)（([^（）]*)）/g, (_, word: string, inner: string) => { evidence.push(word ? `${inboxActionLabel(word) ?? word}：${inner}` : inner); return word; }).trim();
  return { head, evidence: [...evidence, ...tail.map(t => t.trim()).filter(Boolean)] };
}

type Fixed = Exclude<Conclusion['kind'], 'approval' | 'quota' | 'stuck'>;
const SAID: Record<StatusSaid, Fixed | 'stuck'> = {
  // core 只在票刚结束时报"完成了/未核实"，那时一定还没验收，所以就是等你确认（第 233 条）。
  done: 'awaiting', delivered: 'awaiting', ended: 'awaiting', failed: 'failed', cancelled: 'cancelled', running: 'running', open: 'open', unknown: 'unknown',
  // "在问你"暂按卡住了显示，问题原话在待你处理卡上。
  stopping: 'stopping', delegating: 'delegating', blocked: 'blocked', question: 'blocked', paused: 'paused', pausing: 'pausing', steer_lost: 'stuck',
};
const FIXED: Record<string, Fixed | 'stuck'> = {
  ...Object.fromEntries((Object.keys(SAID) as StatusSaid[]).map(key => [splitEvidence(STATUS_SAYS[key]).head, SAID[key]])),
  // 现在不再这样汇报，账本里还有。
  '核实或运行受阻，等你处理': 'blocked', '已结束，未核实为 done': 'awaiting', '已结束，没核实是否完成': 'awaiting',
  '请你自己去授权，不能批准工人操作凭据': 'credentials', '请 Banz 自己去授权，不能批准工人操作凭据': 'credentials',
};

/** core 汇报里单个任务的状态段 → 结论；认不出返回 null（调用方原样显示、只拆括号）。 */
export function parseClause(raw: string): { conclusion: Conclusion | null; evidence: string[] } {
  const { head, evidence } = splitEvidence(raw);
  const kind = STUCK_SAID.test(raw) ? 'stuck' : FIXED[head] ?? (head.includes(QUOTA_OUT) ? 'quota' : undefined);
  if (kind) return { conclusion: kind === 'stuck' || kind === 'quota' ? { kind, message: head } : { kind }, evidence };
  const actions = (/^等你处理 ?(.+)$/.exec(head) ?? /^卡在 ?(.+)，等你处理$/.exec(head))?.[1];
  if (actions) return { conclusion: { kind: 'approval', actions: actions.split('、').map(a => a.trim()).filter(Boolean) }, evidence };
  // "的 X 被拒，工人还在执行"：结论是在执行，被拒的动作是依据。
  const denied = /^的 (.+) 被拒，工人还在执行$/.exec(head);
  if (denied?.[1]) return { conclusion: { kind: 'running' }, evidence: [`${denied[1]} 被拒`, ...evidence] };
  return { conclusion: null, evidence };
}

/** 完成汇报后面另起的「工人说」那几行和汇报句分开：句子换成结论句，工人的话原样跟在下面。不是这个形状的消息整条当句子。 */
export function splitReport(text: string): { sentence: string; said: string[] } {
  const [sentence = '', ...rest] = text.split('\n\n');
  const said = rest.join('\n').split('\n').filter(Boolean);
  return said.length && said.every(line => /^「.+」工人说（未核实）：/.test(line)) ? { sentence, said } : { sentence: text, said: [] };
}

// 「；」后面有两样是主人要看的正文，不是依据：工人问的原话、做完了哪一步。原句见 core 的 statusText、stepsText。
const ASKED = /^(工人在问你问题，等你回答)；问的是：([\s\S]+?)(?=；元替你答了 \d+ 个问题|；[^；]+ 被你拒了|$)/;
const STEPPED = /；(刚做完「[\s\S]+（\d+\/\d+）)/;
/** 一张票的状态段 → 气泡里的那句和依据。 */
function clauseText(clause: string): { text: string; evidence: string[] } {
  const asked = ASKED.exec(clause);
  if (asked) return { text: `工人在问：${asked[2]}`, evidence: parseClause(clause.replace(ASKED, '$1')).evidence };
  const stepped = STEPPED.exec(clause)?.[1];
  const { conclusion, evidence } = parseClause(stepped ? clause.replace(STEPPED, '') : clause);
  return { text: stepped ?? (conclusion ? conclusionText(conclusion) : splitEvidence(clause).head), evidence };
}

/**
 * 元的汇报句（core 原文 "N 个任务：标题 状态，标题 状态。"）按已知任务名切开，每段换成结论句。
 * 只说一件事时不报「1 个任务：」。切不准（任务名对不上、条数不符）就整句原样，只把括号解释挪进依据。
 */
export function reportSentence(text: string, titles: readonly string[]): { text: string; evidence: string[] } | null {
  // 收尾是工人那句问话时，问号就是句尾。
  const m = /^(\d+) 个任务：([\s\S]+?)(?:。|(?<=问的是：[\s\S]*[？?！!]))$/.exec(text.trim());
  if (!m?.[1] || !m[2]) return null;
  const count = Number(m[1]);
  const lead = count === 1 ? '' : `${count} 个任务：`;
  const known = [...new Set(titles)].filter(Boolean).sort((a, b) => b.length - a.length);
  const parts: { title: string; clause: string }[] = [];
  let rest = m[2];
  while (rest) {
    const title = known.find(t => rest.startsWith(`${t} `));
    if (!title) { parts.length = 0; break; }
    const after = rest.slice(title.length + 1);
    const cut = Math.min(...known.map(t => after.indexOf(`，${t} `)).filter(i => i >= 0), after.length);
    parts.push({ title, clause: after.slice(0, cut) });
    rest = after.slice(cut + 1);
  }
  if (parts.length !== count) {
    const evidence: string[] = [];
    const body = m[2].replace(/（([^（）]*)）/g, (_, inner: string) => { evidence.push(inner); return ''; });
    return { text: `${lead}${body}。`, evidence };
  }
  const evidence: string[] = [];
  const clauses = parts.map(({ title, clause }) => {
    const said = clauseText(clause);
    evidence.push(...said.evidence.map(e => `${title}：${e}`));
    return `${title} ${said.text}`;
  });
  return { text: `${lead}${clauses.join('，')}。`.replace(/([？?！!])[，。]/gu, '$1'), evidence };
}

/** 气泡上面已经挂着任务名时，正文开头多出来的那个名字（连着冒号、空格）；不是这样开头的给空串。 */
export function titleLead(text: string, title: string): string {
  const name = [`「${title}」`, title].find(n => text.startsWith(n));
  // 「X 的推送…」去掉名字就不成句了。
  const gap = name && /^[\s：:]+(?![\s：:的])/.exec(text.slice(name.length))?.[0];
  return gap ? name + gap : '';
}
/** 工人问的原话正摆在输入框上方的卡里：气泡里只说有这回事。 */
export const ASKING = '工人在问你问题，等你回答。';

/** 汇报在气泡以外的地方露一行时的字：和气泡里同一句；不是汇报的原样还回去。 */
export const reportLine = (text: string, titles: readonly string[]): string => reportSentence(splitReport(text).sentence, titles)?.text ?? text;
/** 整段汇报的字：同一句，下面跟着工人说的几行。 */
export function reportWords(text: string, titles: readonly string[]): string {
  const { sentence, said } = splitReport(text);
  return [reportLine(sentence, titles), ...said.length ? [said.join('\n')] : []].join('\n\n');
}
