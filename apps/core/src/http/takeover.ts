import type { Hono } from 'hono';
import { z } from 'zod';
import { dispatchPrep } from '../agent/tools/tasks.ts';
import type { CommandDispatchDeps } from '../commands/dispatch.ts';
import { Tickets } from '../ledger/tickets.ts';
import type { Ticket } from '@yuan/shared';
import { planView, resumePlan } from '../agent/plans.ts';
import { newId } from '../ledger/ids.ts';
import { ownerChoseWorker } from '../ledger/worker-quota.ts';
import { requestSteer, sessionForgotten, SteerError } from '../ledger/steers.ts';
import { switchModel } from '../workers/peers.ts';
import type { WorkersRegistry } from '../workers/registry.ts';
import { lastSuccessor, recommendWorker, successorOf, takeOver, takeoverChoices, unfinished } from '../workers/takeover.ts';
import { workerName } from '../workers/task-dir.ts';

const handover = z.object({ worker: z.string() });

// 看板的暂停、继续、换工人：换之前先问能交给谁（元推荐一个），再交出去。挂在 mountBoard 之后，会话检查由它的 /api/* 中间件管。
export function mountTakeover(app: Hono, deps: CommandDispatchDeps): void {
  const tickets = new Tickets(deps.ledger, deps.config.report);
  const changed = (id: string) => { const view = tickets.view(id); if (view) deps.emit({ type: 'task.updated', data: view }); };
  app.get('/api/tasks/:id/takeover', (c) => {
    const ticket = tickets.get(c.req.param('id')); const workers = deps.workers();
    if (!ticket || ticket.bot_id || !workers) return c.json({ error: '任务不存在' }, 404);
    const taken = successorOf(deps.ledger, ticket.id);
    if (taken) return c.json({ error: `已经交给 ${workerName(deps.ledger, taken.worker)} 接着做了`, ticket_id: taken.id }, 409);
    if (!tickets.view(ticket.id)?.controls?.includes('switch')) return c.json({ error: ticket.status === 'ended' ? '任务已结束，无需更换工人' : '现在不能更换工人，请先处理等待中的事项' }, 409);
    return c.json(takeoverChoices(deps.ledger, deps.yuan.workerContext(), workers, new Date(), ticket));
  });
  // 模型档位原票派工时已经校验过，这里不再列模型。
  const takeWith = (workers: WorkersRegistry) => {
    const ctx = deps.yuan.workerContext();
    const prepare = dispatchPrep({ report: deps.config.report, ledger: deps.ledger, workers, status: ctx, dataDir: deps.dataDir, deviceId: deps.config.agent.device_id,
      ...deps.repoAliases && { repoAliases: deps.repoAliases }, via: () => 'web', ...deps.externalTools && { externalTools: deps.externalTools }, timezone: deps.config.timezone, catalogs: null });
    return (id: string, worker: string) => takeOver({ ledger: deps.ledger, report: deps.config.report, prepare, modelFor: (ticket, was, to) => switchModel(ctx, workers, ticket, was, to) }, id, worker);
  };
  // 停下的清单接着做：停的那步已经有人接手就接最后那张；没做成的交给元推荐的人接手；做完却被叫停的让原工人带着停下的原因续做。
  app.post('/api/plans/:id/resume', (c) => {
    const workers = deps.workers(); if (!workers) return c.json({ error: '工人还没就绪' }, 409);
    const take = takeWith(workers); const touched: string[] = [];
    const r = resumePlan(deps.ledger, c.req.param('id'), (id, note) => {
      const ticket = tickets.get(id) as Ticket;
      const taken = lastSuccessor(deps.ledger, id);
      if (taken) { touched.push(id, taken.id); return taken.id; }
      if (unfinished(ticket)) {
        const was = tickets.latest(id)?.worker ?? '';
        const t = take(id, recommendWorker(deps.yuan.workerContext(), workers, new Date(), was, ticket)?.worker ?? was);
        if (!t.ok) return t;
        touched.push(id, t.ticket_id); return t.ticket_id;
      }
      if (ticket.outcome !== 'done' || ticket.branch_discarded_at !== null || sessionForgotten(deps.ledger, id)) return null;
      try { requestSteer(deps.ledger, { ticketId: id, text: `主人让这一步接着做${note ? `。上次停下是因为：${note}` : '。'}`, source: 'router', op: `plan-resume:${id}:${Date.now()}`, reopen: true }); }
      catch (error) { if (error instanceof SteerError) return { ok: false, code: 'steer_refused', text: error.message }; throw error; }
      touched.push(id); return id;
    });
    if (!r.ok) return c.json({ error: r.text, code: r.code }, r.code === 'plan_unknown' ? 404 : 409);
    deps.emit({ type: 'plan.updated', data: r.plan });
    for (const t of touched) { changed(t); deps.taskUpdated?.(t); }
    deps.wakeEffects?.(); deps.yuan.kick();
    return c.json({ plan: r.plan }, 202);
  });
  const act = (id: string, run: () => boolean, refused: string) => {
    if (!tickets.latest(id)) return { body: { error: '任务不存在' }, status: 404 as const };
    if (!run()) return { body: { error: refused }, status: 409 as const };
    changed(id); deps.wakeEffects?.();
    return { body: { task: tickets.view(id) }, status: 202 as const };
  };
  app.post('/api/tasks/:id/pause', (c) => {
    const id = c.req.param('id');
    const r = act(id, () => tickets.pause(newId('pause-http'), id), '任务没有在运行，无需暂停');
    return c.json(r.body, r.status);
  });
  app.post('/api/tasks/:id/resume', (c) => {
    const id = c.req.param('id');
    const r = act(id, () => tickets.resume(id), '任务没有暂停，无需继续');
    return c.json(r.body, r.status);
  });
  app.post('/api/tasks/:id/takeover', async (c) => {
    const worker = handover.safeParse(await c.req.json().catch(() => null)).data?.worker;
    const workers = deps.workers();
    if (worker === undefined || !workers?.workers[worker]) return c.json({ error: '没有这个工人' }, 400);
    const id = c.req.param('id');
    const r = takeWith(workers)(id, worker);
    if (!r.ok) return c.json({ error: r.text, code: r.code }, r.code === 'takeover_unknown' ? 404 : 409);
    ownerChoseWorker(deps.ledger, r.ticket_id);
    // 看板点的没有元的那一轮可连，接手票跟原票记在同一件事上。
    const episode = deps.ledger.db.prepare('SELECT episode_id FROM tickets WHERE id=?').get(id) as { episode_id: string | null } | undefined;
    if (episode?.episode_id) deps.ledger.db.prepare('UPDATE tickets SET episode_id=? WHERE id=? AND episode_id IS NULL').run(episode.episode_id, r.ticket_id);
    for (const t of new Set([id, r.ticket_id])) { changed(t); deps.taskUpdated?.(t); }
    // 接手票挂回了清单那一步，清单从停下变成接着跑。
    const plan = tickets.view(r.ticket_id)?.plan;
    if (plan) deps.emit({ type: 'plan.updated', data: planView(deps.ledger, plan.id) });
    deps.wakeEffects?.();
    return c.json({ ticket_id: r.ticket_id, text: r.text, task: tickets.view(r.ticket_id) }, 202);
  });
}
