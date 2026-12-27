import { expect, it } from 'vitest';
import type { TaskTranscriptResponse } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';

it('任务对话流：折好的条目加 through；账本专用事件不进；不存在 404', async () => {
  const f = fixture(); await f.auth();
  const a = f.ledger.db.prepare('SELECT id FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1').get(f.ticket.id) as { id: string };
  const add = (kind: string, payload: unknown) => Number(f.ledger.db.prepare('INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,?,?,?)').run(a.id, kind, JSON.stringify(payload), '2026-12-04T00:00:00Z').lastInsertRowid);
  add('message_chunk', { content: { text: '开始' } }); add('message_chunk', { content: { text: '干活' } });
  add('tool_call', { title: 'Read a.ts', toolCallId: 'c1' });
  const last = add('usage_update', { used: 1 });
  const body = await (await f.req(`/api/ui/tasks/${f.ticket.id}/transcript`)).json() as TaskTranscriptResponse;
  expect(body.entries.map(e => e.kind === 'said' ? e.text : e.steps.map(s => s.text))).toEqual(['开始干活', ['Read a.ts']]);
  expect(body.through).toBe(last - 1);
  // 手机要的那份：收工那段带着拆好的交代。
  add('message_chunk', { content: { text: '写好了。\n\n细节在后面' } }); add('stop', { status: 'completed' });
  const lean = await (await f.req(`/api/ui/tasks/${f.ticket.id}/transcript?lean=1`)).json() as TaskTranscriptResponse;
  expect(lean.entries.at(-1)).toMatchObject({ kind: 'said', final: true, report: { lead: '写好了', body: '细节在后面' } });
  expect((await f.req('/api/ui/tasks/tkt-none/transcript')).status).toBe(404);
});
it('一步的原始内容：点开才取，同一次调用后来的输出并进来；记录没了 404', async () => {
  const f = fixture(); await f.auth();
  const a = f.ledger.db.prepare('SELECT id FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1').get(f.ticket.id) as { id: string };
  const add = (kind: string, payload: unknown) => Number(f.ledger.db.prepare('INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,?,?,?)').run(a.id, kind, JSON.stringify(payload), '2026-12-04T00:00:00Z').lastInsertRowid);
  const first = add('tool_call', { title: 'Bash', kind: 'execute', toolCallId: 'c1', rawInput: { command: 'pnpm test' } });
  add('tool_result', { toolCallId: 'c2', rawOutput: '别的调用' });
  add('tool_result', { toolCallId: 'c1', status: 'completed', rawOutput: '全绿' });
  expect(await (await f.req(`/api/ui/steps/${first}`)).json()).toEqual({ command: 'pnpm test', output: '全绿' });
  expect((await f.req('/api/ui/steps/999999')).status).toBe(404);
});
