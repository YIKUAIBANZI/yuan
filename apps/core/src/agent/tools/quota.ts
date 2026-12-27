// 派活前看各家余量：额度与预算沿用看板，工人状态沿用派工检查。
import { z } from 'zod';
import type { SettingsDeps } from '../../settings/http.ts';
import { monthFull } from '../../metrics/month.ts';
import { usageView } from '../../settings/usage-view.ts';
import { brainOf } from '../../workers/models.ts';
import { workerViews } from '../../workers/status.ts';
import type { YuanTool } from '../types.ts';

const args = z.strictObject({ refresh: z.boolean().default(true) });
type Deps = Pick<SettingsDeps, 'ledger' | 'live' | 'env' | 'apiModels' | 'quota'> & { now?: () => Date };
type Refresh = { requested: boolean; status: 'cached' | 'refreshed' | 'failed' | 'unavailable'; completed_at?: string; error?: string };

export const quotaTools = (deps: Deps): (() => YuanTool[]) => () => [{
  name: 'get_quota', label: '查额度',
  description: '派活前查各家、各工人的额度和手上几件活，决定派给谁、是否等额度重置。默认 refresh=true：先和看板「用量 → 额度」的刷新按钮一样向支持现读的提供方拉取，再返回。refresh=false 只读已有采样。quotas 按家 id 分组，各窗口给 window、label、left_pct（剩余百分比）、resets_at（额度重置时间）、read_at（真实采样时间）；没有读数代表未知，不代表满额。checked_at 是查询时间，refresh.completed_at 只是本次刷新操作结束时间；即使刷新成功，不支持现读或未返回新读数的家仍是旧采样，以 read_at 判断新旧。刷新失败仍返回已有读数，在 refresh.error 说明原因。workers 给可用/限额状态（按刚读到的额度和之后做成的活现算；和 dispatch_task 里写的不一致时以这里为准）、running 和 quota_group（对应 quotas.id；null 表示无订阅额度组），同家可能有多组窗口，不表示所有模型都共用每个窗口。limits.day.used 是今日已用词元，limits.day.tokens 和 limits.ticket.tokens 是每天/每票预算上限（null 表示未设）。',
  parameters: { type: 'object', properties: { refresh: { type: 'boolean', default: true, description: '默认先刷新额度；false 只读缓存' } }, additionalProperties: false },
  execute: async (_id, raw) => {
    const { refresh: requested } = args.parse(raw);
    const now = deps.now ?? (() => new Date());
    let refresh: Refresh = { requested, status: 'cached' };
    if (requested) {
      if (!deps.quota) refresh = { requested, status: 'unavailable', error: '当前没有额度刷新接口，返回已有采样' };
      else {
        try {
          await deps.quota();
          refresh = { requested, status: 'refreshed', completed_at: now().toISOString() };
        } catch (error) {
          refresh = { requested, status: 'failed', completed_at: now().toISOString(), error: error instanceof Error ? error.message : String(error) };
        }
      }
    }
    const at = now();
    const { quotas, limits } = usageView(deps, { range: '7d', source: 'all' }, at);
    const groups = new Map(Object.entries(deps.live.workers.workers).map(([name, w]) => [name, brainOf(w) ?? null]));
    const workers = workerViews({ ...deps, monthFull: () => monthFull(deps.ledger, deps.live.config, at) }, deps.live.workers, at).map(w => ({ ...w, quota_group: groups.get(w.name) ?? null }));
    const details = { checked_at: at.toISOString(), refresh, quotas, limits, workers };
    return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
  },
}];
