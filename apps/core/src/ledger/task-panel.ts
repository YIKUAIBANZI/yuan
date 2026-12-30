import { panelKey, type PanelRef, type PanelItem, type PanelDrop, type PanelSnapshot, type PanelEntry } from '@yuan/shared';
import type { Ledger } from './db.ts';
import { newId } from './ids.ts';

export class PanelConflict extends Error {}
const bump = (ledger: Ledger): void => { ledger.db.prepare('UPDATE task_panel_state SET rev=rev+1 WHERE id=1').run(); };
/** 收起的票或清单又接着做：放回列表，还在 8 秒撤销期里的移除作废。看板那头由 core 的定时循环按 rev 推。 */
export function showAgain(ledger: Ledger, { kind, id }: PanelRef): void {
  const shown = ledger.db.prepare('UPDATE task_panel_items SET dismissed_at=NULL WHERE item_kind=? AND item_id=? AND dismissed_at IS NOT NULL').run(kind, id).changes;
  const kept = ledger.db.prepare("UPDATE task_panel_drop_ops SET state='undone' WHERE item_kind=? AND item_id=? AND state='pending'").run(kind, id).changes;
  if (shown || kept) bump(ledger);
}
/** 人工面板状态（置顶、收起）独立于工人 rev。 */
export class TaskPanel {
  readonly ledger: Ledger;
  readonly namespace: string;
  readonly catalog: () => PanelEntry[];
  readonly timezone: string;
  constructor(ledger: Ledger, catalog: () => PanelEntry[], timezone = 'UTC') { this.timezone=timezone; this.ledger=ledger; this.namespace=(ledger.db.prepare('SELECT namespace FROM task_panel_state WHERE id=1').get() as { namespace: string }).namespace; this.catalog=catalog; }
  rev(): number { return (this.ledger.db.prepare('SELECT rev FROM task_panel_state WHERE id=1').get() as { rev: number }).rev; }
  private bump(): void { bump(this.ledger); }
  snapshot(): PanelSnapshot {
    const db = this.ledger.db;
    const items = db.prepare('SELECT item_kind AS kind,item_id AS id,pinned,dismissed_at FROM task_panel_items').all() as (Omit<PanelItem, 'pinned'> & { pinned: number })[];
    return { namespace: this.namespace, timezone:this.timezone, rev: this.rev(), items: items.map(i => ({ ...i, pinned: !!i.pinned })),
      drops: db.prepare("SELECT id AS op,item_kind AS kind,item_id AS id,due_at,state FROM task_panel_drop_ops WHERE state='pending'").all() as PanelDrop[] };
  }
  private check(ref: PanelRef, rev: number): void {
    if (rev !== this.rev() || !this.catalog().some(i => panelKey(i) === panelKey(ref))) throw new PanelConflict('面板已变化，请重试');
  }
  /** 工人的票还没结束：不能从列表移除，否则它在看不见的地方接着跑。 */
  private active(ref: PanelRef): boolean { return ref.kind === 'task' && this.ledger.db.prepare("SELECT 1 FROM tickets WHERE id=? AND status<>'ended' AND bot_id IS NULL").get(ref.id) !== undefined; }
  private ensure(ref: PanelRef): void { this.ledger.db.prepare('INSERT OR IGNORE INTO task_panel_items(item_kind,item_id) VALUES(?,?)').run(ref.kind, ref.id); }
  patch(ref: PanelRef, rev: number, patch: Partial<Pick<PanelItem, 'pinned' | 'dismissed_at'>>): PanelSnapshot {
    return this.ledger.db.transaction(() => {
      this.check(ref, rev); this.ensure(ref);
      const db = this.ledger.db;
      if (patch.pinned !== undefined) db.prepare('UPDATE task_panel_items SET pinned=? WHERE item_kind=? AND item_id=?').run(+patch.pinned, ref.kind, ref.id);
      if (patch.dismissed_at !== undefined) db.prepare('UPDATE task_panel_items SET dismissed_at=? WHERE item_kind=? AND item_id=?').run(patch.dismissed_at, ref.kind, ref.id);
      this.bump(); return this.snapshot();
    })();
  }
  drop(ref: PanelRef, rev: number, now = Date.now()): PanelSnapshot {
    return this.ledger.db.transaction(() => {
      this.check(ref,rev);
      if (this.active(ref)) throw new PanelConflict('请先停止任务，再从列表移除');
      this.ledger.db.prepare("INSERT OR IGNORE INTO task_panel_drop_ops VALUES(?,?,?,?,?,'pending',?)").run(newId('drop'),ref.kind,ref.id,rev,now+8000,new Date(now).toISOString());
      this.bump(); return this.snapshot();
    })();
  }
  undo(op: string, now = Date.now()): PanelSnapshot {
    return this.ledger.db.transaction(() => {
      const result = this.ledger.db.prepare("UPDATE task_panel_drop_ops SET state='undone' WHERE id=? AND state='pending' AND due_at>?").run(op,now);
      if (!result.changes) throw new PanelConflict('撤销窗口已结束');
      this.bump(); return this.snapshot();
    })();
  }
  /** 在 core 的定时循环中运行，重启后从账本恢复。 */
  commitDue(now = Date.now()): PanelRef[] {
    return this.ledger.db.transaction(() => {
      const db = this.ledger.db; const changed: PanelRef[] = [];
      const ops = db.prepare("SELECT id AS op,item_kind AS kind,item_id AS id FROM task_panel_drop_ops WHERE state='pending' AND due_at<=?").all(now) as (PanelRef & { op: string })[];
      for (const op of ops) {
        // 这 8 秒里又接着做了的不收。
        const active = this.active(op);
        if (!active) { this.ensure(op); db.prepare('UPDATE task_panel_items SET dismissed_at=? WHERE item_kind=? AND item_id=?').run(new Date(now).toISOString(),op.kind,op.id); }
        db.prepare("UPDATE task_panel_drop_ops SET state=? WHERE id=?").run(active ? 'undone' : 'committed',op.op); changed.push(op);
      }
      if (changed.length) this.bump(); return changed;
    })();
  }
}
