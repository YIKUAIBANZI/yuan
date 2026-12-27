import type { Hono } from 'hono';
import { LEDGER_ONLY_EVENT_KINDS, parseReport, taskStep, taskTranscript, type IntentFrame, type SettingsResponse, type TaskStepResponse, type TaskThreadResponse, type TaskTranscriptResponse, type WorkerEvent } from '@yuan/shared';
import { hops } from '../workers/takeover.ts';
import type { Config } from '../config.ts';
import { mountWorkers, workerPayload, type WorkerDeps } from './workers.ts';
import type { Ledger } from '../ledger/db.ts';
import { resultCard } from '../ui/result-card.ts';
import { rating } from '../feedback/index.ts';

// 界面线查询（ADR-050、051），工人页的读写在 workers.ts；会话检查由 mountBoard 的 /api/* 中间件负责，必须挂在它之后。
const intentFrame = (mandate: string): IntentFrame | null => {
  try {
    const value = (JSON.parse(mandate) as { intent_frame?: unknown }).intent_frame;
    if (!value || typeof value !== 'object') return null;
    const { text, assumptions } = value as { text?: unknown; assumptions?: unknown };
    if (typeof text !== 'string' || !Array.isArray(assumptions)) return null;
    return { text, assumptions: assumptions.filter((a): a is string => typeof a === 'string' && a !== '') };
  } catch { return null; }
};

export function mountUi(app: Hono, { ledger, config, ...workerDeps }: { ledger: Ledger; config?: Config } & Omit<WorkerDeps, 'ledger'>): void {
  const db = ledger.db;
  const workerList = workerPayload({ ledger, ...workerDeps });
  app.get('/api/ui/tasks/:id/thread', (c) => {
    const id = c.req.param('id');
    const ticket = db.prepare('SELECT id,goal,mandate,created_at FROM tickets WHERE id=?').get(id) as { id: string; goal: string; mandate: string; created_at: string } | undefined;
    if (!ticket) return c.json({ error: '任务不存在' }, 404);
    const span = db.prepare('SELECT MIN(started_at) AS started_at, MAX(ended_at) AS ended_at, SUM(ended_at IS NULL) AS open FROM assignments WHERE ticket_id=?').get(id) as { started_at: string | null; ended_at: string | null; open: number | null };
    return c.json({ id: ticket.id, goal: ticket.goal, intent_frame: intentFrame(ticket.mandate), created_at: ticket.created_at,
      started_at: span.started_at, ended_at: (span.open ?? 0) > 0 ? null : span.ended_at } satisfies TaskThreadResponse);
  });
  // 任务详情的对话流：这张票所有派次的全部工人事件，不分页，折好再给。
  // 接手的票从最早那张票说起，每次换人插一条分隔，之后是接手工人的。
  app.get('/api/ui/tasks/:id/transcript', (c) => {
    const id = c.req.param('id');
    if (!db.prepare('SELECT 1 FROM tickets WHERE id=?').get(id)) return c.json({ error: '任务不存在' }, 404);
    const eventsOf = (ticket: string) => db.prepare(`SELECT e.* FROM worker_events e JOIN assignments a ON a.id=e.assignment_id
      WHERE a.ticket_id=? AND e.kind NOT IN (${LEDGER_ONLY_EVENT_KINDS.map(() => '?').join(',')}) ORDER BY e.id`).all(ticket, ...LEDGER_ONLY_EVENT_KINDS) as WorkerEvent[];
    const events = eventsOf(id);
    const handovers = hops(ledger, id).map(({ at, from, worker, next, reason }) => ({ at, from, worker, next, reason }));
    const entries = [...handovers.flatMap(h => taskTranscript(eventsOf(h.from))), ...taskTranscript(events)];
    // 手机没有拆交代的代码：收工那段替它拆好（看板自己拆）。
    const cut = c.req.query('lean') === undefined ? entries : entries.map(e => e.kind === 'said' && e.final ? { ...e, report: parseReport(e.text) } : e);
    return c.json({ entries: cut, through: events.at(-1)?.id ?? 0, ...handovers.length && { handovers } } satisfies TaskTranscriptResponse);
  });
  // 点开一步才取它的原始内容；step 是这一步头一条事件的号，折成 ×N 的给头一次的。
  app.get('/api/ui/steps/:event', (c) => {
    const first = db.prepare('SELECT * FROM worker_events WHERE id=?').get(Number(c.req.param('event'))) as WorkerEvent | undefined;
    if (!first) return c.json({ error: '这一步的记录已经清掉了' }, 404);
    const events = db.prepare(`SELECT * FROM worker_events WHERE assignment_id=? AND id>=? AND kind IN ('tool_call','tool_result')
      AND json_extract(payload,'$.toolCallId')=(SELECT json_extract(payload,'$.toolCallId') FROM worker_events WHERE id=?) ORDER BY id`).all(first.assignment_id, first.id, first.id) as WorkerEvent[];
    return c.json(taskStep(events.length > 0 ? events : [first]) satisfies TaskStepResponse);
  });
  // 结果卡（D57）：只在票已结束时给；没结束 409，不提前说结论。
  app.get('/api/ui/tasks/:id/result', (c) => {
    const id = c.req.param('id');
    const ticket = db.prepare('SELECT status FROM tickets WHERE id=?').get(id) as { status: string } | undefined;
    if (!ticket) return c.json({ error: '任务不存在' }, 404);
    if (ticket.status !== 'ended') return c.json({ error: '任务还没结束' }, 409);
    const card = resultCard(ledger, id);
    if (!card) return c.json({ error: '任务不存在' }, 404);
    const feedback = rating(ledger, 'result', id);
    return c.json({ ...card, ...(feedback && { feedback }) });
  });
  // 设置页（SPEC 5.6）：只回配置里真有的值；没接工人表给 null，不猜。
  app.get('/api/ui/settings', async (c) => {
    if (!config) return c.json({ error: '设置不可用' }, 404);
    const registry = workerDeps.workers();
    const workers = registry ? (await workerList(registry)).workers : null;
    const tiers = ['router', 'fallback', 'consolidate'] as const;
    return c.json({
      name: config.agent.name,
      models: tiers.map(tier => { const m = config.models[tier]; return { tier, provider: m?.provider ?? null, model: m?.model ?? null, thinking: m?.thinking ?? null }; }),
      workers,
      thresholds: [
        { key: 'digest_every_min', label: '阶段汇报合并间隔', value: `${config.report.digest_every_min} 分钟` },
      ],
    } satisfies SettingsResponse);
  });
  mountWorkers(app, { ledger, ...workerDeps });
}
