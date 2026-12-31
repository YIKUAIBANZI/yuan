// 设置页「汇报」：汇报方式、主动消息的渠道先后，另外改名字。
import type { Hono } from 'hono';
import { z } from 'zod';
import { CHANNEL_IDS, REPORT_MODES, REPORT_MODE_LABELS, VIA_LABELS, type NotifyResponse, type ReportOption } from '@yuan/shared';
import { proactiveCandidates } from '../channels/sender.ts';
import { change, type SettingsDeps } from './http.ts';

const reportBody = z.strictObject({ mode: z.enum(REPORT_MODES) });
const orderBody = z.strictObject({ order: z.array(z.enum(CHANNEL_IDS)).refine(o => new Set(o).size === o.length) });
const nameBody = z.strictObject({ name: z.string().transform(s => s.trim()).pipe(z.string().min(1).max(20)) });

const SAMPLES: Omit<ReportOption, 'label'>[] = [
  { id: 'phase', sample: ['刚做完登录页，接着做支付页（2/5）。', '刚做完支付页，接着做订单页（3/5）。', '网站做好了，五个页面手机上也正常。'] },
  { id: 'mute', sample: ['除了支付页，其余都做完了。商户后台登录好了回我「好了」，我接着做。', '网站做好了，五个页面手机上也正常。'] },
  { id: 'all_done', sample: ['网站和海报都做好了，网站五个页面手机上也正常。'] },
];
export const OPTIONS: ReportOption[] = SAMPLES.map(o => ({ ...o, label: REPORT_MODE_LABELS[o.id] }));

function view(deps: SettingsDeps): NotifyResponse {
  const { ledger, channels, live } = deps;
  const connected = proactiveCandidates(ledger, channels, ledger.spokeVia()).filter(c => channels.connected(c));
  return {
    report: { mode: live.config.report.default_mode, options: OPTIONS },
    channels: connected.map(id => ({ id, label: VIA_LABELS[id] })),
  };
}

export function mountNotify(app: Hono, deps: SettingsDeps): void {
  app.get('/api/settings/notify', c => c.json(view(deps)));
  app.put('/api/settings/notify/report', async (c) => {
    const body = reportBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    change(deps, 'report.mode', body.data.mode);
    return c.json(view(deps));
  });
  app.put('/api/settings/notify/channels', async (c) => {
    const body = orderBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    change(deps, 'channels.order', body.data.order);
    return c.json(view(deps));
  });
  app.put('/api/settings/name', async (c) => {
    const body = nameBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '名字要 1 到 20 个字' }, 400);
    change(deps, 'agent.name', body.data.name);
    return c.json({ name: body.data.name });
  });
}
