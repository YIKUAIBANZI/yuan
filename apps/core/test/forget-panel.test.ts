import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { TaskPanel } from '../src/ledger/task-panel.ts';
import { computeForgetScope, FORGET_NO_CONTENT } from '../src/memory/forget.ts';
import { initDataDir } from '../src/init.ts';

it('实际面板记录只有结构元数据：每个文本列登记无原文，忘掉词不选中置顶、标记、排序和撤销', () => {
  const data = mkdtempSync(join(tmpdir(), 'yuan-forget-panel-')); initDataDir(data);
  const ledger = new Ledger(data);
  try {
    const first = { kind: 'task' as const, id: 'task-one' };
    const second = { kind: 'task' as const, id: 'task-two' };
    const panel = new TaskPanel(ledger, () => [{ ...first, scope: 'waiting' }, { ...second, scope: 'waiting' }]);
    panel.patch(first, panel.snapshot().rev, { pinned: true });
    panel.patch(second, panel.snapshot().rev, { pinned: true });
    // 排序入口已拿掉，表还在；老数据里的行也不能被忘掉词选中。
    for (const [n, ref] of [first, second].entries()) ledger.db.prepare('INSERT INTO task_panel_ranks VALUES(?,?,?,?)').run(ref.kind, ref.id, 'pinned', n * 1024);
    panel.drop(first, panel.snapshot().rev, 1000);
    const before = panel.snapshot();
    expect(before.items).toHaveLength(2); expect(ledger.db.prepare('SELECT count(*) AS n FROM task_panel_ranks').get()).toEqual({ n: 2 }); expect(before.drops).toHaveLength(1);
    const tables = ['task_panel_items', 'task_panel_ranks', 'task_panel_drop_ops', 'task_panel_state'];
    const unclassified = tables.flatMap(table => {
      const columns = ledger.db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; type: string }[];
      return columns.filter(c => /TEXT/i.test(c.type) && !FORGET_NO_CONTENT[table]?.includes(c.name)).map(c => `${table}.${c.name}`);
    });
    expect(unclassified, '不能为了补齐迁移把枚举、主键或时间误当作原文擦除').toEqual([]);
    const scope = computeForgetScope(data, ledger, ['重要', 'pinned', first.id, before.namespace], null);
    expect(scope.ledger_rows.filter(row => tables.includes(row.table))).toEqual([]);
    expect(panel.snapshot()).toEqual(before);
  } finally { ledger.close(); rmSync(data, { recursive: true, force: true }); }
});
