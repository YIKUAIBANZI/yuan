import type { Hono, Context } from 'hono';
import { z } from 'zod';
import { panelDayKey, type PanelEntry } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { TaskPanel, PanelConflict } from '../ledger/task-panel.ts';
import { Tickets } from '../ledger/tickets.ts';
import { planView, planViews } from '../agent/plans.ts';
import { listInbox } from '../ledger/inbox.ts';
import { liveConvs } from '../conversations/store.ts';
import type { StreamHub } from './server.ts';
import type { Conversations } from '../conversations/service.ts';

export function taskPanelPlans(ledger: Ledger) {
  const plans = planViews(ledger);const seen = new Set(plans.map(p => p.id));
  const retained = ledger.db.prepare("SELECT p.id FROM plans p JOIN task_panel_items i ON i.item_kind='plan' AND i.item_id=p.id ORDER BY p.updated_at DESC").all() as { id:string }[];
  return [...plans,...retained.filter(p => !seen.has(p.id)).map(p => planView(ledger,p.id))];
}
export function panelCatalog(ledger: Ledger, timezone: string, convs?: Conversations): PanelEntry[] {
  const tasks = new Tickets(ledger).list();const plans = taskPanelPlans(ledger);const inbox = listInbox(ledger);
  const waiting: PanelEntry[]=[];const running: PanelEntry[]=[];const ended: { entry:PanelEntry;at:string|null }[]=[];
  const groupOf = new Map<string,string>();
  const endedAt = (t: typeof tasks[number]) => t.ended_at ?? t.accepted_at ?? t.branch_discarded_at ?? t.events.at(-1)?.at ?? null;
  const needsAccept = (t: typeof tasks[number]) => !t.bot && !t.plan?.held && (t.outcome==='done' || t.outcome==='end') && !t.accepted_at && !t.branch_discarded_at && !t.used_by;
  const scope = (at:string|null,settled:boolean) => `ended:${at ? panelDayKey(at,timezone) : 'unknown'}:${settled ? 'settled' : 'open'}`;
  for(const t of tasks) {
    // 换人接手以后等的是接手的那张，旧票上没答的卡不再算；看板的列表也只列接手的那张。
    const waits=t.taken_over_by ? [] : inbox.filter(i=>i.status==='open' && (i.approval?.ticket_id ?? i.context?.ticket_id ?? i.recovery?.ticket_id)===t.id && (t.ticket_status!=='ended' || !i.recovery));
    // 主人暂停的不算等他，还挂着审批卡也照进行中摆；元在替他答工人的也不算。
    const group=t.waiting_on==='paused' || (t.waiting_on==='delegating' && !waits.length) ? 'running' : waits.length || (t.ticket_status!=='ended' && !t.bot && !['queued','starting','running','stop_requested'].includes(t.status)) ? 'waiting' : t.ticket_status==='ended' ? 'ended' : 'running';
    groupOf.set(t.id,group);
    // 还在办的票只有清单也在办时才挂在清单下；清单已经结束的，看板把它单列。
    if(t.plan && group!=='waiting' && plans.some(p=>p.id===t.plan?.id && (group==='ended' || p.status==='active'))) continue;
    if(group==='waiting') waiting.push({kind:'task',id:t.id,scope:group});
    else if(group==='running') running.push({kind:'task',id:t.id,scope:group});
    else {
      const settled=!needsAccept(t) && (t.bot ? ['done','end','cancelled'].includes(t.outcome ?? '') : !!t.accepted_at || !!t.branch_discarded_at || !!t.used_by || t.status==='stopped' || (t.outcome!=='failed' && t.status!=='failed'));
      const at=endedAt(t);ended.push({entry:{kind:'task',id:t.id,scope:scope(at,settled)},at});
    }
  }
  const activePlans:PanelEntry[]=[];
  for(const p of plans) {
    if(p.status==='active') { activePlans.push({kind:'plan',id:p.id,scope:'running'});continue; }
    const children=tasks.filter(t=>t.plan?.id===p.id && groupOf.get(t.id)==='ended');
    const at=children.map(t=>endedAt(t) ?? '').sort().at(-1) || p.revisions.at(-1)?.at || null;
    ended.push({entry:{kind:'plan',id:p.id,scope:scope(at,!children.some(needsAccept) && (p.status==='done' || p.stop_reason==='cancelled'))},at});
  }
  const waitingConvs:PanelEntry[]=[];const runningConvs:PanelEntry[]=[];
  for(const c of liveConvs(ledger.db).filter(c=>c.task===1)) {
    const scope=convs?.state(c.id)==='running' ? 'running' : 'waiting';
    (scope==='running' ? runningConvs : waitingConvs).push({kind:'conversation',id:c.id,scope});
  }
  // 顺序与面板投影相同。
  return [...waitingConvs,...waiting,...activePlans,...runningConvs,...running,...ended.sort((a,b)=>(b.at ?? '').localeCompare(a.at ?? '')).map(i=>i.entry)];
}

const refSchema = z.object({ kind: z.enum(['task','plan','conversation']),id: z.string().min(1) });
const revision = z.number().int().nonnegative();
const patchSchema = z.object({ expectedRev:revision,pinned:z.boolean().optional(),dismissed_at:z.null().optional() });
const dropSchema = z.object({ item:refSchema,expectedRev:revision });
async function json(c: Context): Promise<unknown> { try { return await c.req.json(); } catch { return undefined; } }
export function mountTaskPanel(app: Hono, options: { ledger: Ledger; timezone: string; hub: StreamHub; convs?: Conversations }) {
  const { ledger, timezone, hub, convs } = options;
  const panel = new TaskPanel(ledger,() => panelCatalog(ledger,timezone,convs),timezone);
  const publish = () => { const snapshot = panel.snapshot(); hub.publish({ type: 'task-panel.updated', data: snapshot }); return snapshot; };
  app.get('/api/task-panel', c => c.json(panel.snapshot()));
  app.patch('/api/task-panel/items/:kind/:id', async c => {
    const parsed = patchSchema.safeParse(await json(c));const target = refSchema.safeParse({ kind:c.req.param('kind'),id:c.req.param('id') });
    if (!parsed.success || !target.success) return c.json({ error:'面板参数无效' },400);const b = parsed.data;
    try { panel.patch(target.data,b.expectedRev,b); return c.json(publish()); }
    catch (e) { if (e instanceof PanelConflict) return c.json({ error: e.message, snapshot: panel.snapshot() },409); throw e; }
  });
  app.post('/api/task-panel/drop', async c => {
    const parsed = dropSchema.safeParse(await json(c));if (!parsed.success) return c.json({ error:'面板参数无效' },400);const b = parsed.data;
    try { panel.drop(b.item,b.expectedRev); return c.json(publish()); }
    catch (e) { if (e instanceof PanelConflict) return c.json({ error: e.message, snapshot: panel.snapshot() },409); throw e; }
  });
  app.post('/api/task-panel/drop/:op/undo', c => {
    try { panel.undo(c.req.param('op')); return c.json(publish()); }
    catch (e) { if (e instanceof PanelConflict) return c.json({ error: e.message, snapshot: panel.snapshot() },409); throw e; }
  });
  return panel;
}
