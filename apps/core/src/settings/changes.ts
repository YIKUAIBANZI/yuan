// 元在聊天里改过的设置：看板列出来，能撤销；元的撤销工具走同一个函数。
import type { Hono } from 'hono';
import { VIA_LABELS, type SettingChangesResponse, type Via } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { change, type SettingsDeps } from './http.ts';
import { OPTIONS } from './notify.ts';
import { getSetting, type Budget, type SettingKey, type SettingValues } from './store.ts';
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

type Cells = Record<string, unknown>;
// 三把尺子存在 budget 一个键里，按把算；别的设置整个算一格。
const cells = (key: SettingKey, json: string | null): Cells => json === null ? {} : key === 'budget' ? JSON.parse(json) as Cells : { value: JSON.parse(json) as unknown };
// 一格都没变的是原样重存：主人又定了一次，整条都算动过。
const touched = (r: Row): string[] => {
  const was = cells(r.key, r.before); const now = cells(r.key, r.after);
  const moved = Object.keys(now).filter(k => JSON.stringify(was[k]) !== JSON.stringify(now[k]));
  return moved.length ? moved : Object.keys(now);
};

/**
 * 只撤这一条：它改过的那一格，后来没人再动就放回去；后来又动过的，现在的值不动（全都没动时 kept 是 true）。
 * 已撤过的原样返回；没有这条返回 null。
 */
export function undoChange(deps: Deps, id: number): (Row & { kept: boolean }) | null {
  const { db } = deps.ledger;
  const row = db.prepare('SELECT * FROM setting_changes WHERE id = ?').get(id) as Row | undefined;
  if (!row) return null;
  if (row.undone_at !== null || row.before === null) return { ...row, kept: false };
  const rows = db.prepare('SELECT * FROM setting_changes WHERE key = ? ORDER BY id').all(row.key) as Row[];
  const back: Cells = {};
  for (const k of touched(row)) {
    const same = rows.filter(r => touched(r).includes(k));
    if (same.some(r => r.id > id && r.undone_at === null)) continue;
    // 前面那条要是已经撤了，它留下的值不能再放回来：往前找到还算数的那条，一条都没有就是最初的值。
    const prior = same.filter(r => r.id < id);
    const live = prior.findLast(r => r.undone_at === null);
    const first = prior[0] ?? row;
    back[k] = live ? cells(row.key, live.after)[k] : cells(row.key, first.before)[k];
  }
  const done = [id];
  const kept = Object.keys(back).length === 0;
  // 放回去这一下和被撤的那条抵消，不算后来又改过。
  if (!kept) done.push(change(deps, row.key, (row.key === 'budget' ? { ...getSetting(deps.ledger, 'budget'), ...back } : back.value) as never, 'owner'));
  for (const n of done) db.prepare('UPDATE setting_changes SET undone_at = ? WHERE id = ?').run(new Date().toISOString(), n);
  return { ...row, kept };
}

/** 元最近一次还没撤的改动；撤掉并返回那句话，没有返回 null。 */
export function undoLatest(deps: Deps): string | null {
  const last = deps.ledger.db.prepare("SELECT * FROM setting_changes WHERE actor = 'yuan' AND undone_at IS NULL ORDER BY id DESC LIMIT 1").get() as Row | undefined;
  if (!last) return null;
  return undoChange(deps, last.id)?.kept ? `${text(last)}（后来又改过，现在的值没动）` : text(last);
}

export function mountChanges(app: Hono, deps: SettingsDeps): void {
  app.get('/api/settings/changes', c => c.json(listChanges(deps.ledger)));
  app.post('/api/settings/changes/:id/undo', c => {
    if (!undoChange(deps, Number(c.req.param('id')))) return c.json({ error: '没有这条改动' }, 404);
    return c.json(listChanges(deps.ledger));
  });
}
