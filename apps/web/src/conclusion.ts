import type { InboxItem, TaskView } from '@yuan/shared';
import { inboxActionLabel } from '@yuan/shared';

/**
 * 结论句（Banz 11-08 c）：主流折叠行和元的汇报句是同一句，都从 conclusionText 出。
 * 括号里的解释、"；"后面的补充都是依据，只进可展开的那一层，不进结论句。
 */
export type Conclusion =
  | { kind: 'open' | 'running' | 'stopping' | 'delegating' | 'awaiting' | 'done' | 'failed' | 'cancelled' | 'ended' | 'unknown' | 'credentials' | 'blocked' | 'accepted' | 'discarded' | 'used' | 'paused' }
  // core 的"卡在 X，等你处理"和"等你处理 X"对 Banz 是一回事：等你批准 X。
  | { kind: 'approval'; actions: string[] }
  | { kind: 'quota'; message: string };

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
    case 'unknown': return '工人状态未知';
    case 'credentials': return '需要授权凭据';
    case 'blocked': return '任务受阻，待处理';
    case 'accepted': return '已完成';
    case 'discarded': return '分支已丢弃';
    case 'used': return '并入下一步';
    case 'paused': return '已暂停';
    case 'approval': return `待批准${c.actions.map(a => inboxActionLabel(a) ?? a).join('、')}`;
    case 'quota': return c.message;
  }
}

/**
 * 从看板状态推结论（折叠行用）。判定顺序逐条对齐 core reports.ts 的 statusWithoutDecisions，只是不带括号解释：
 * 额度/代答只在等你处理时算；停止请求优先；审批不看工单状态——工人还在跑时也可能有待批的审批。
 */
export function conclusionOf(task: TaskView, items: readonly InboxItem[]): Conclusion {
  const waiting = task.ticket_status === 'waiting_user';
  if (waiting && task.worker_quota) return { kind: 'quota', message: task.worker_quota.message };
  if (waiting && task.delegations.some(d => d.status === 'pending')) return { kind: 'delegating' };
  if (task.waiting_on === 'paused') return { kind: 'paused' };
  if (task.status === 'stop_requested') return { kind: 'stopping' };
  const actions = [...new Set(items.filter(item => item.kind === 'approval').map(item => {
    const detail = item.approval?.detail;
    return detail !== null && typeof detail === 'object' && 'action' in detail && typeof detail.action === 'string' ? detail.action : null;
  }).filter((action): action is string => action !== null))];
  const credentials = actions.includes('credentials') || items.some(item => item.body !== null && typeof item.body === 'object' && 'type' in item.body && item.body.type === 'credentials');
  if (credentials) return { kind: 'credentials' };
  if (actions.length > 0) return { kind: 'approval', actions };
  // core 汇报不分"在问"和"受阻"（都是"核实或运行受阻"），折叠行跟着只说卡住了；问题原话在待你处理卡上。
  if (waiting) return { kind: 'blocked' };
  if (task.ticket_status === 'ended') {
    if (task.branch_discarded_at) return { kind: 'discarded' };
    if (task.accepted_at) return { kind: 'accepted' };
    // 后面一单拿它的产物接着做，不单独等验收，那一单验收时一起收。
    if (task.used_by) return { kind: 'used' };
    // 和 groupOf 同口径：done/end 没验收没丢弃就是等你确认；bot 的票元看过就算交了。
    if (task.outcome === 'done' || task.outcome === 'end') return { kind: task.bot ? 'done' : 'awaiting' };
    return { kind: task.outcome === 'failed' ? 'failed' : task.outcome === 'cancelled' ? 'cancelled' : 'ended' };
  }
  if (task.status === 'unknown') return { kind: 'unknown' };
  return { kind: task.ticket_status === 'open' ? 'open' : 'running' };
}

/** 把括号解释和"；"补充拆出来当依据。结果卡行也用它：括号里的话只在点开后出现。 */
export function splitEvidence(raw: string): { head: string; evidence: string[] } {
  const [first = '', ...tail] = raw.split('；');
  const evidence: string[] = [];
  // 括号前是动作代号（push 等）时依据带上动作名，免得两个括号分不清各指哪个。
  const head = first.replace(/([a-z_]*)（([^（）]*)）/g, (_, word: string, inner: string) => { evidence.push(word ? `${inboxActionLabel(word) ?? word}：${inner}` : inner); return word; }).trim();
  return { head, evidence: [...evidence, ...tail.map(t => t.trim()).filter(Boolean)] };
}

/** core 汇报里单个任务的状态段 → 结论；认不出返回 null（调用方原样显示、只拆括号）。 */
export function parseClause(raw: string): { conclusion: Conclusion | null; evidence: string[] } {
  const { head, evidence } = splitEvidence(raw);
  const fixed: Record<string, Conclusion['kind']> = {
    // core 只在票刚结束时报"完成了/未核实"，那时一定还没验收，所以就是等你确认（第 233 条）。
    完成了: 'awaiting', 交付了: 'awaiting', 失败了: 'failed', 已确认停止: 'cancelled', 在执行: 'running', 等待开工: 'open', 工人状态未知: 'unknown',
    '停止请求已记录，尚未确认': 'stopping', '工人提了问题，元在看': 'delegating', '核实或运行受阻，等你处理': 'blocked',
    '已结束，未核实为 done': 'awaiting', '已结束，没核实是否完成': 'awaiting', '已结束，还没核实结果': 'awaiting',
    // 代码主线第 175/174 条改过的原文（rebase 合并时补，第 177 条）；"在问你"暂按卡住了显示，问题原话在待你处理卡上。
    '卡住了：核实或运行受阻，等你处理': 'blocked', '工人在问你问题，等你回答': 'blocked', '请你自己去授权，不能批准工人操作凭据': 'credentials',
    // 改称呼之前的汇报句，账本里还有。
    '请 Banz 自己去授权，不能批准工人操作凭据': 'credentials',
  };
  const kind = fixed[head];
  if (kind && kind !== 'approval' && kind !== 'quota') return { conclusion: { kind } as Conclusion, evidence };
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

/**
 * 元的汇报句（core 原文 "N 个任务：标题 状态，标题 状态。"）按已知任务名切开，每段换成结论句。
 * 切不准（任务名对不上、条数不符）就整句原样，只把括号解释挪进依据。
 */
export function reportSentence(text: string, titles: readonly string[]): { text: string; evidence: string[] } | null {
  const m = /^(\d+) 个任务：([\s\S]+)。$/.exec(text.trim());
  if (!m?.[1] || !m[2]) return null;
  const count = Number(m[1]);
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
    return { text: `${count} 个任务：${body}。`, evidence };
  }
  const evidence: string[] = [];
  const clauses = parts.map(({ title, clause }) => {
    const parsed = parseClause(clause);
    evidence.push(...parsed.evidence.map(e => `${title}：${e}`));
    return `${title} ${parsed.conclusion ? conclusionText(parsed.conclusion) : splitEvidence(clause).head}`;
  });
  return { text: `${count} 个任务：${clauses.join('，')}。`, evidence };
}
