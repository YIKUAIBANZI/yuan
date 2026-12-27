import { z } from 'zod';
import type { Ledger } from '../ledger/db.ts';
import type { Ticket } from '@yuan/shared';
import { git } from '../workers/worktree.ts';
import { liveBots } from './store.ts';
import { cancelTicket, enqueueBot } from './assign.ts';

type Plan = { id: string; rev: number; thread_id: string; turn_id: string; src_event_ids: string };
type Step = { title: string; expect: string; context?: string; product_bot?: string; review_bot?: string };
const line = z.string().trim().min(1).max(500);
const criteria = z.object({ criteria: z.array(z.object({ expected: line, example: line })).min(1).max(8) });
const review = z.object({ checks: z.array(z.object({ id: line, status: z.enum(['pass','fail','unknown']), actual: line, evidence: z.string() })).min(1).max(8) });
const decode = (s: string) => { try { return JSON.parse(s) as unknown; } catch { return null; } };

export const rules = {
  product: '仅输出 JSON {"criteria":[{"expected":"可观察结果","example":"验证输入和反例"}]}。1 到 8 条，覆盖用户明确条件，不新增要求。歧义先用 ask_yuan。',
  review: '仅输出 JSON {"checks":[{"id":"A1","status":"pass","evidence":"V12.1","actual":"具体观察"}]}。逐项给出 pass、fail 或 unknown。引用本次实际证据编号，缺证据填 unknown 和空编号。仅复核证据，未独立运行。'
};
const key = (p: Plan) => `delivery:${p.id}:${p.rev}:`;
export function stopDelivery(l: Ledger, p: Plan) {
  const rows = l.db.prepare("SELECT id FROM tickets WHERE status<>'ended' AND json_extract(mandate,'$.collaboration.plan')=?").all(p.id) as {id:string}[];
  for (const row of rows) cancelTicket(l,row.id);
}

type Gate = { state:'wait' } | { state:'stop' | 'pass' | 'redo'; note:string };
function answer(l: Ledger, p: Plan, step: Step, role: keyof typeof rules, ref: string, context: string): Gate {
  const bot = liveBots(l.db).find(b => b.name === (role === 'product' ? step.product_bot : step.review_bot));
  if (!bot) return {state:'stop',note:'专岗已不在岗'};
  const id = enqueueBot(l, {bot, thread:p.thread_id, turn:p.turn_id, src:JSON.parse(p.src_event_ids) as string[], via:l.lastVia(),
    title:(role === 'product' ? '定需求 · ' : '复核 · ') + step.title, goal:step.expect, deliverable:role === 'product' ? '验收条件与样例' : '逐项核验记录',
    acceptance:['只核对当前修订，按指定格式交回'],context,op:key(p)+role+ref,collaboration:{plan:p.id,rev:p.rev,role}});
  const t = l.db.prepare('SELECT status,outcome,mandate FROM tickets WHERE id=?').get(id) as Ticket;
  if (t.status !== 'ended') return {state:'wait'};
  const response = (JSON.parse(t.mandate) as {response?:string}).response;
  return t.outcome === 'done' && response ? {state:'pass',note:response} : {state:'stop',note:'专岗未交付，请检查任务记录'};
}

export function prepareProduct(l: Ledger,p: Plan,s: Step): Gate {
  const a=answer(l,p,s,'product','',s.context ?? '');
  if(a.state!=='pass') return a;
  const parsed=criteria.safeParse(decode(a.note));
  if(!parsed.success) return {state:'stop',note:'产品岗未返回有效验收项'};
  return {state:'pass',note:parsed.data.criteria.map((c,i)=>`A${i+1}  ${c.expected}（${c.example}）`).join('\n')};
}

type Proof = Partial<Pick<import('../workers/completion.ts').CompletionEvidence,'prove'|'test_output_tail'>> & { head?:string; verdict:string; checks:{status:string;check:{kind:string; name?:string};reason:string;tail?:string}[] };
export function reviewDelivery(l: Ledger,p: Plan,s: Step,t:Ticket): Gate {
  const missing:Gate={state:'stop',note:'当前提交缺少可核实的测试证据，未通过复核'};
  if(t.outcome!=='done') return missing;
  const row=l.db.prepare("SELECT e.id,e.payload,e.assignment_id,s.branch FROM worker_events e JOIN assignments a ON a.id=e.assignment_id JOIN sessions s ON s.id=a.session_id WHERE e.kind='verify' AND a.id=(SELECT id FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1) ORDER BY e.id DESC LIMIT 1").get(t.id) as {id:number;payload:string;assignment_id:string;branch:string}|undefined;
  if(!row) return missing;
  const proof=JSON.parse(row.payload) as Proof;
  const m=JSON.parse(t.mandate) as {repo?:string; deliveryCriteria?:string};
  if (!m.repo || !m.deliveryCriteria || !proof.head || !row.branch || proof.verdict!=='pass') return missing;
  try { if(git(m.repo,['rev-parse',`refs/heads/${row.branch}^{commit}`]).trim()!==proof.head) return missing; }
  catch { return missing; }
  const evidence = proof.checks.flatMap((c,i) => {
    if (c.status !== 'pass') return [];
    const kind = c.check.kind === 'criterion' ? c.check.name : c.check.kind;
    const prove = proof.prove;
    const output = kind === 'command' ? c.tail : kind === 'tests_pass' ? proof.test_output_tail
      : kind === 'tests_prove' && prove?.head?.tail.trim() ? JSON.stringify({
          command: prove.command, head: prove.head.tail.slice(-1000), base: prove.base?.tail.slice(-400)
        }) : undefined;
    if (!output?.trim()) return [];
    return [{id: `V${row.id}.${i+1}`, check: c.check, reason: c.reason, output: output.slice(-1800)}];
  });
  if (!evidence.length || proof.checks.some(c=>c.status!=='pass')) return missing;
  const binding=[t.id,row.assignment_id,proof.head,row.id].join(':');
  const a=answer(l,p,s,'review',binding,JSON.stringify({binding,criteria:m.deliveryCriteria,evidence}));
  if(a.state!=='pass') return a;
  const checks=review.safeParse(decode(a.note)).data?.checks;
  const n=m.deliveryCriteria.split('\n').filter(str=>/^A\d+ {2}/.test(str)).length;
  if(!checks || checks.length!==n || !checks.every((_,i)=>checks.some(c=>c.id==='A'+(i+1)))) return {state:'stop',note:'复核项缺失或重复'};
  const note=checks.map(c=>`${c.id} ${c.status} ${c.evidence} ${c.actual}`).join('\n');
  if(checks.some(c=>c.status==='unknown'||!evidence.some(e=>e.id===c.evidence))) return {state:'stop',note:'缺证或证据编号无效。'+note};
  return {state:checks.some(c=>c.status==='fail')?'redo':'pass',note:`证据复核 R${p.rev} @${proof.head.slice(0,10)}\n${note}`};
}
