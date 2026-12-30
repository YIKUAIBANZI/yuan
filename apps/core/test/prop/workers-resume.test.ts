// 续会话被回绝、核验不过时，账本上和 Banz 看到什么。
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { requestSteer } from '../../src/ledger/steers.ts';
import { AcpAdapter } from '../../src/workers/acp-adapter.ts';
import { fixture } from '../m3-fixture.ts';
import { waitFor } from '../helpers.ts';

const agent = fileURLToPath(new URL('./workers-acp-agent.mjs', import.meta.url));

for (const message of ['No conversation found with session ID: sess-1', '会话文件损坏（第 3 行）']) {
  it(`工人回绝续会话「${message}」：只接一次，Banz 看到原话`, async () => {
    let refusing = false;
    const f: ReturnType<typeof fixture> = fixture('cancel', (input, adapter) => refusing
      ? new AcpAdapter({ env: { PATH: process.env.PATH, HOME: f.d }, command: { command: process.execPath, args: [agent, JSON.stringify({ refuse: { code: -32603, message } }), f.log] } }).start(input)
      : adapter.start(input));
    await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'running');
    const first = f.latest(); await f.restart();
    f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE id=?").run(first.id);
    f.ledger.db.prepare("UPDATE tickets SET status='waiting_user' WHERE id=?").run(f.ticket.id);
    refusing = true;
    requestSteer(f.ledger, { ticketId: f.ticket.id, text: '接着做', source: 'router', op: 'steer:1' });
    await f.execute('send_steer');
    while (f.effects().some((e) => e.kind === 'resume' && e.status === 'pending')) await f.execute('resume');
    expect(f.rows().filter((r) => r.method === 'session/resume')).toHaveLength(1);
    const told = (f.ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' ORDER BY rowid").all() as { body: string }[]).map((r) => (JSON.parse(r.body) as { result: string }).result);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(message);
    expect(f.latest().status).toBe('failed');
  });
}

it('核验不过又断了连接：这一单结束，不再起新工人', async () => {
  let starts = 0;
  const f = fixture('bad-mode-hangup', (input, adapter) => { starts++; return adapter.start(input); });
  await f.execute('start_assignment').catch(() => {});
  await waitFor(() => !['queued', 'starting', 'running'].includes(f.latest().status));
  expect(f.latest().status).toBe('failed');
  expect(f.effects().filter((e) => e.kind === 'resume')).toEqual([]);
  expect(starts).toBe(1);
});
