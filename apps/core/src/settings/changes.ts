// 元在聊天里改过的设置：看板列出来，能撤销；元的撤销工具走同一个函数。
import type { Hono } from 'hono';
import { VIA_LABELS, type SettingChangesResponse, type Via } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { monthCap } from '../metrics/month.ts';
import { change, type SettingsDeps } from './http.ts';
import { OPTIONS } from './notify.ts';
import type { Budget, SettingKey, SettingValues } from './store.ts';
import { wan } from './usage.ts';

type Row = { id: number; key: SettingKey; before: string | null; after: string; actor: string; at: string; turn_id: string | null; undone_at: string | null };
type Deps = Pick<SettingsDeps, 'ledger' | 'live' | 'emit'>;

/** 这次改动用一句话怎么说。 */
export function describeChange(key: SettingKey, before: string | null, after: string): string {
  const to = JSON.parse(after) as SettingValues[SettingKey];
  if (key === 'report.mode') return `汇报方式已改为：${OPTIONS.find(o => o.id === to)?.label}`;
  if (key === 'channels.order') return `主动消息先发：${(to as string[]).map(id => VIA_LABELS[id as Via]).join('、')}`;
  if (key === 'agent.name') return `名称已改为：${to as string}`;
  if (key === 'mac.keep_awake') return `执行任务时防止休眠：${to ? '开' : '关'}`;
  if (key === 'mac.awake_plugged') return `接通电源时防止休眠：${to ? '开' : '关'}`;
  if (key === 'workers.sandbox') return `沙盒：${to ? '开' : '关'}`;
  if (key === 'permissions.policy') return '执行权限已更改';
  if (key === 'pulse') return `主动：${to ? '开' : '关'}`;
  if (key === 'budget') {
    const now = to as Budget; const was = before ? JSON.parse(before) as Budget : null;
    return now.day_tokens !== was?.day_tokens ? `每日上限已改为：${wan(now.day_tokens ?? 0)}词元` : `每个任务上限已改为：${wan(now.ticket_tokens ?? 0)}词元`;
  }
  return `${key} 已更改`;
}

const text = (r: Row) => describeChange(r.key, r.before, r.after);

export function listChanges(ledger: Ledger): SettingChangesResponse {
  const rows = ledger.db.prepare("SELECT * FROM setting_changes WHERE actor = 'yuan' ORDER BY id DESC LIMIT 20").all() as Row[];
  return { changes: rows.map(r => ({ id: r.id, turn_id: r.turn_id, text: text(r), undone: r.undone_at !== null })) };
}

/** 改回去：把这个键放回流水里的 before，流水标成已撤。已撤过的原样返回；没有这条返回 null。 */
export function undoChange(deps: Deps, id: number): Row | null {
  const row = deps.ledger.db.prepare('SELECT * FROM setting_changes WHERE id = ?').get(id) as Row | undefined;
  if (!row) return null;
  if (row.undone_at === null && row.before !== null) {
    // 三把尺子存在一个键里，而元只改得了前两把：撤它的改动，不能把主人后来设的每月上限一起带走。
    const before = JSON.parse(row.before) as object;
    change(deps, row.key, (row.key === 'budget' ? { ...before, month_usd: monthCap(deps.ledger) } : before) as never, 'owner');
    deps.ledger.db.prepare('UPDATE setting_changes SET undone_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }
  return row;
}

/** 元最近一次还没撤的改动；撤掉并返回那句话，没有返回 null。 */
export function undoLatest(deps: Deps): string | null {
  const last = deps.ledger.db.prepare("SELECT * FROM setting_changes WHERE actor = 'yuan' AND undone_at IS NULL ORDER BY id DESC LIMIT 1").get() as Row | undefined;
  if (!last) return null;
  undoChange(deps, last.id);
  return text(last);
}

export function mountChanges(app: Hono, deps: SettingsDeps): void {
  app.get('/api/settings/changes', c => c.json(listChanges(deps.ledger)));
  app.post('/api/settings/changes/:id/undo', c => {
    if (!undoChange(deps, Number(c.req.param('id')))) return c.json({ error: '没有这条改动' }, 404);
    return c.json(listChanges(deps.ledger));
  });
}
