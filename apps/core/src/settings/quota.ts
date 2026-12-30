// 左栏底下的额度小窗：每家还剩多少。和用量页「额度」读的是同一份读数，这里只挑 5 小时和每周两种窗口。
import type { Hono } from 'hono';
import type { QuotaResponse, QuotaRow, QuotaWindow } from '@yuan/shared';
import { isDeepseek, type Balance } from '../agent/brain/balance.ts';
import { iconOf } from '../agent/brain/catalog.ts';
import { presetIcon } from '../agent/brain/preset-icons.ts';
import { logFailure } from '../log.ts';
import type { SettingsDeps } from './http.ts';
import { getSetting } from './store.ts';
import { familyName, groupLabel, quotaGroup, quotaSamples } from './usage-view.ts';

// Codex、Claude 的地址取自它们自己的命令行程序；Google 的来自 Google One 帮助页。
const GOOGLE = 'https://one.google.com/ai/credits';
const TOPUPS: Record<string, string> = {
  codex: 'https://chatgpt.com/settings/usage', claude: 'https://claude.ai/settings/usage',
  // 目录里自带的和从登记处加的，是两个 id。
  antigravity: GOOGLE, 'antigravity-acp': GOOGLE, deepseek: 'https://platform.deepseek.com/top_up',
};
const WINDOWS: Record<number, 'short' | 'week'> = { 300: 'short', 10080: 'week' };
// Claude 的 seven_day_opus 这类只管一个型号，也是一周；这里只要管全部型号的那条，分型号的在用量页看。
const oneModel = (window: string) => window.startsWith('seven_day_');

/** 一行的 id 是「家/组」。 */
const familyOf = (r: QuotaRow) => r.id.split('/')[0] ?? '';

export function quotaRows(deps: Pick<SettingsDeps, 'ledger' | 'live' | 'apiModels'>, now = new Date()): QuotaRow[] {
  const rows = new Map<string, QuotaRow>();
  for (const s of quotaSamples(deps, now)) {
    const slot = WINDOWS[s.window_mins ?? 0];
    if (!slot || oneModel(s.window)) continue;
    const group = groupLabel(s.window); const id = `${s.family}/${quotaGroup(s.window)}`;
    const icon = iconOf(s.family);
    const row = rows.get(id) ?? { id, label: familyName(s.family), ...(group && { group }), ...(icon && { icon }) };
    const read: QuotaWindow = { left_pct: Math.min(100, Math.max(0, 100 - s.used_pct)), resets_at: s.resets_at, read_at: s.at };
    rows.set(id, { ...row, [slot]: read });
  }
  // 先后跟着模型页里主人排的；不在里面的（只当工人用的）排后面。
  const chain = getSetting(deps.ledger, 'brain.chain') ?? [];
  const rank = (r: QuotaRow) => { const i = chain.indexOf(familyOf(r)); return i < 0 ? chain.length : i; };
  return [...rows.values()].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}

export function mountQuota(app: Hono, deps: SettingsDeps): void {
  // 余额只留在内存里：null 是没存 key，undefined 是还没读到。
  let balance: Balance | null | undefined;
  const view = (): QuotaResponse => {
    const rows = quotaRows(deps);
    // 按量付费的排最后：它没有额度条，夹在中间不好比。
    if (deps.balance && balance !== null && deps.apiModels().some(isDeepseek)) rows.push({ id: 'deepseek', label: familyName('deepseek'), icon: presetIcon('deepseek'), balance: balance ?? null });
    const families = [...new Set(rows.map(familyOf))];
    return { rows, topups: families.flatMap((f) => { const url = TOPUPS[f]; return url ? [{ label: familyName(f), url }] : []; }) };
  };
  app.get('/api/settings/quota', (c) => c.json(view()));
  // 一家读不到不耽误别家：那家的额度留着上次的数，带着是多久前读的；余额没有时间可写，读不到就不给旧数。
  app.post('/api/settings/quota/refresh', async (c) => {
    const failed = (e: unknown) => { logFailure(deps.dataDir, deps.live.config.timezone, 'quota_refresh_failed', e); };
    await Promise.all([
      deps.quota?.().catch(failed),
      deps.balance?.().then((b) => { balance = b; }, (e: unknown) => { balance = undefined; failed(e); }),
    ]);
    return c.json(view());
  });
}
