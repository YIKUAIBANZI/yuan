// 工人清单（只读）：模型页连着、没停用的提供方就是工人，这里只报它们此刻能不能派、在用哪个模型、手上几张票。
import type { Hono } from 'hono';
import type { WorkersResponse, WorkerView } from '@yuan/shared';
import type { BrainModel } from '../agent/brain/types.ts';
import type { Ledger } from '../ledger/db.ts';
import { brainOf, workerCatalog, type WorkerModelOption } from '../workers/models.ts';
import type { WorkersRegistry } from '../workers/registry.ts';
import { workerViews, type WorkerContext } from '../workers/status.ts';

export type WorkerDeps = { ledger: Ledger; workers: () => WorkersRegistry | undefined; workerContext: () => WorkerContext; brains: () => Record<string, { listModels(): Promise<BrainModel[]> }> };

export function workerPayload(deps: WorkerDeps) {
  return async (registry: WorkersRegistry): Promise<WorkersResponse> => {
    // 命令行报的是模型 id，换成它自己的名字；同一家只问一次。
    const asked = new Map<string, Promise<WorkerModelOption[]>>();
    const workers = await Promise.all(workerViews(deps.workerContext(), registry, new Date()).map(async (v): Promise<WorkerView> => {
      const w = registry.workers[v.name];
      const brain = w && brainOf(w);
      if (!w || brain === undefined || v.model === null) return v;
      if (!asked.has(brain)) asked.set(brain, workerCatalog(w, { brains: deps.brains, apiModels: () => deps.workerContext().apiModels() }));
      const options = await asked.get(brain) as WorkerModelOption[];
      return { ...v, model: options.find(o => o.id === v.model)?.label ?? v.model };
    }));
    return { workers };
  };
}

export function mountWorkers(app: Hono, deps: WorkerDeps): void {
  const payload = workerPayload(deps);
  // 没接工人表的 core（只在测试里）这一页不可用。
  app.get('/api/workers', async (c) => {
    const registry = deps.workers();
    return registry ? c.json(await payload(registry)) : c.json({ error: '设置不可用' }, 404);
  });
}
