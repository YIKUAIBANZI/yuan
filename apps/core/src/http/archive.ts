// 设置 → 归档：退役的 bot、收起来的直连对话、旁聊、任务交的文件，一处看、当场恢复。
import type { Hono } from 'hono';
import type { ArchiveGroup, ArchiveResponse, ArchivedItem, CoreEvent } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import type { Conversations } from '../conversations/service.ts';
import type { Bots } from '../bots/service.ts';

export function mountArchive(app: Hono, o: { ledger: Ledger; convs: Conversations; bots: Bots; emit: (e: CoreEvent) => void }): void {
  const { ledger, convs, bots } = o;
  const page = (): ArchiveResponse => {
    const { agent, side } = convs.archived();
    const files = ledger.db.prepare(`SELECT f.id, f.name AS title, t.title AS note, f.archived_at FROM agent_files f LEFT JOIN tickets t ON t.id=f.ticket_id
      WHERE f.archived_at IS NOT NULL ORDER BY f.archived_at DESC, f.rowid DESC`).all() as ArchivedItem[];
    const groups: ArchiveGroup[] = [{ kind: 'bot', label: 'bot', items: bots.archived() }, { kind: 'agent', label: '对话', items: agent }, { kind: 'side', label: '旁聊', items: side }, { kind: 'file', label: '文件', items: files }];
    return { groups: groups.filter((g) => g.items.length > 0) };
  };

  app.get('/api/archive', (c) => c.json(page()));

  app.post('/api/archive/:kind/:id/restore', (c) => {
    const { kind, id } = c.req.param();
    if (kind === 'file') {
      if (ledger.db.prepare('UPDATE agent_files SET archived_at=NULL WHERE id=? AND archived_at IS NOT NULL').run(id).changes === 0) return c.json({ error: '没有这条归档' }, 404);
    } else if (kind === 'bot') {
      const r = bots.restore(id);
      if (r) return c.json({ error: r.error }, r.status);
    } else if (kind === 'agent' || kind === 'side') {
      const r = convs.restore(kind, id);
      if (r) return c.json({ error: r.error }, r.status);
    } else return c.json({ error: '没有这条归档' }, 404);
    // 任务详情靠它重取文件；对话那边 restore 自己发 conversations.changed。
    o.emit({ type: 'settings.changed', data: { key: 'archive' } });
    return c.json(page());
  });
}
