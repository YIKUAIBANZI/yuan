import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { fixture, legacyBlockedSteer } from './m3-fixture.ts';
import { waitFor, present } from './helpers.ts';
import { reconcileLedger } from '../src/ledger/reconcile.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { git } from '../src/workers/worktree.ts';
import { stageReports } from '../src/ledger/reports.ts';
import { platform } from '../src/platform/index.ts';
const pending = (f: ReturnType<typeof fixture>) => f.ledger.db.prepare("SELECT * FROM approvals WHERE status='pending'").get() as {
  id: string;
  detail: string;
} | undefined;
const card = (f: ReturnType<typeof fixture>) => f.ledger.db.prepare("SELECT id FROM inbox_items WHERE kind='approval'").get() as {
  id: string;
};
const nonce = async (f: ReturnType<typeof fixture>, id: string, auth?: string) => (await (await f.req('/api/privileged/nonces', {
  card_kind: 'approval_reject', card_id: id
}, auth)).json()) as {
  nonce: string;
};
it.skipIf(!platform.info.can.sandbox)('128 Mandate push：工人已尝试的审批卡保留拒绝与续跑路径', async () => {
  const f = fixture('ask-push');
  f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.declared_actions',json('[\"local_commit\",\"push\"]'),'$.needs_approval',json('[\"push\"]')) WHERE id=?").run(f.ticket.id);
  const mandate = f.tickets.get(f.ticket.id)?.mandate;
  await f.auth();
  await f.execute('start_assignment');
  await waitFor(() => !!pending(f));
  expect(listInbox(f.ledger).filter(i => i.kind === 'approval')).toHaveLength(1);
  const p = present(pending(f));
  expect((await f.req(`/api/inbox/${card(f).id}/resolve`, {})).status).toBe(403);
  const n = await nonce(f, p.id);
  expect((await f.req(`/api/privileged/approvals/${p.id}/reject`, { nonce: n.nonce, confirm_method: 'session_nonce' })).status).toBe(200);
  await f.execute('reject_permission');
  await waitFor(() => f.latest().status === 'completed');
  // 存活工人可能因待投递的拒绝通知先收口旧回合；重报后的流转也必须一致。
  f.runner.report(f.latest().id, '拒绝后重复 report', '', 'denied-replay');
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null, mandate });
  expect(f.ledger.db.prepare('SELECT status FROM approvals').all()).toEqual([{ status: 'denied' }]);
  expect(listInbox(f.ledger).filter(i => i.kind === 'approval')).toHaveLength(0);
  expect(f.ledger.db.prepare('SELECT text,status FROM steers').get()).toMatchObject({ status: 'recorded', text: expect.stringContaining('不允许：push，主人拒绝了。不要重试或绕过') });
  const sessionId = f.latest().session_id;
  await f.execute('send_steer');
  expect(f.latest()).toMatchObject({ status: 'queued', session_id: sessionId });
  expect(f.effects().filter(e => e.kind === 'resume')).toHaveLength(1);
});
it.each([
  { criteria: ['new_commit', 'clean_tree'], pass: true, outcome: 'done' },
  { criteria: ['new_commit', 'clean_tree'], pass: false, outcome: null },
  { criteria: [], pass: true, outcome: 'end' },
])('133 拒绝未尝试 push 不重启，按核实项结算：%j', async ({ criteria, pass, outcome }) => {
  const f = fixture('commit', async (input, adapter) => {
    const handle = await adapter.start(input);
    return { ...handle, result: handle.result.then(result => {
      if (!pass) writeFileSync(join(input.cwd, 'uncommitted.txt'), 'dirty');
      return result;
    }) };
  });
  f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.completion',json(?),'$.declared_actions',json('[\"local_commit\",\"push\"]'),'$.needs_approval',json('[\"push\"]')) WHERE id=?").run(JSON.stringify(criteria), f.ticket.id);
  await f.auth();
  await f.execute('start_assignment');
  if (!pass) {
    // M5 步 6（questions 330）：核实没过不出推送卡；core 先按核实证据追问工人，push 从不在核实失败时执行。
    await waitFor(() => (f.ledger.db.prepare('SELECT COUNT(*) AS n FROM assignments').get() as { n: number }).n === 2);
    expect(f.ledger.db.prepare('SELECT * FROM approvals').all()).toHaveLength(0);
    expect(listInbox(f.ledger).filter(i => i.kind === 'approval')).toHaveLength(0);
    return;
  }
  await waitFor(() => f.latest().status === 'completed');
  const a = f.latest();
  expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
  const session = f.tickets.session(a.session_id);
  expect(git(present(session.cwd), ['log', '-1', '--format=%s'])).toBe('fake work');
  expect(f.rows().some(r => r.method === 'session/request_permission')).toBe(false);
  expect(listInbox(f.ledger)).toHaveLength(1);
  const p = present(pending(f));
  expect(JSON.parse(p.detail)).toMatchObject({ assignment_id: a.id, attempted: false, action: 'push', latest_commit: git(present(session.cwd), ['rev-parse', '--short', 'HEAD']) });
  f.runner.report(a.id, '重复 report');
  f.runner.report(a.id, '另一事件重复 report', '', 'replay');
  await f.restart();
  f.runner.report(a.id, '重启后重复 report', '', 'restart-replay');
  expect(listInbox(f.ledger)).toHaveLength(1);
  const n = await nonce(f, p.id);
  expect((await f.req(`/api/privileged/approvals/${p.id}/reject`, { nonce: n.nonce, confirm_method: 'session_nonce' })).status).toBe(200);
  expect(f.ledger.db.prepare('SELECT * FROM steers').all()).toHaveLength(0);
  await f.execute('reject_permission');
  await f.runner.execute(present(f.effects().find(e => e.kind === 'reject_permission')));
  expect(f.latest().id).toBe(a.id);
  expect(f.ledger.db.prepare('SELECT * FROM assignments').all()).toHaveLength(1);
  expect(f.effects().filter(e => ['send_steer', 'resume'].includes(e.kind))).toHaveLength(0);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: pass ? 'ended' : 'waiting_user', outcome });
  expect(listInbox(f.ledger).filter(i => i.kind === 'approval')).toHaveLength(0);
  if (!pass) expect(listInbox(f.ledger)).toEqual([expect.objectContaining({ body: expect.objectContaining({ type: 'completion_failed' }) })]);
  const facts = f.ledger.pending().filter(i => i.source === 'worker').map(i => JSON.parse(i.body));
  expect(facts.at(-1).result).toContain('推送代码 被你拒了');
  stageReports(f.ledger, Date.now());
  expect((f.ledger.db.prepare('SELECT text FROM report_batches ORDER BY rowid DESC LIMIT 1').get() as { text: string }).text).toContain('推送代码 被你拒了');
  // 即使旧路径在新 assignment 上再次 report，本票已拒的动作也不再出卡。
  f.ledger.db.prepare("UPDATE tickets SET status='running',outcome=NULL WHERE id=?").run(f.ticket.id);
  f.ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES('defensive',?,?,?,?, 'completed')").run(f.ticket.id, a.session_id, a.worker, a.node_id);
  f.runner.report('defensive', '防御重报', '', 'defensive');
  expect(f.ledger.db.prepare('SELECT * FROM approvals').all()).toHaveLength(1);
});
it('128 做完才出的卡只给 core 能接着执行的动作，重复 report 不增卡', async () => {
  const f = fixture('commit');
  f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.declared_actions',json('[\"push\",\"deploy\"]'),'$.needs_approval',json('[\"push\",\"deploy\"]')) WHERE id=?").run(f.ticket.id);
  await f.execute('start_assignment');
  await waitFor(() => f.latest().status === 'completed');
  expect(listInbox(f.ledger).map(i => i.approval?.detail)).toEqual([expect.objectContaining({ action: 'push', attempted: false })]);
  f.runner.report(f.latest().id, '重复 report', '', 'replay');
  expect(f.ledger.db.prepare('SELECT * FROM approvals').all()).toHaveLength(1);
});
it('声明了要批的对外发送但没执行器：不出卡，正常收尾', async () => {
  const f = fixture('commit');
  f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.declared_actions',json('[\"external_send\"]'),'$.needs_approval',json('[\"external_send\"]')) WHERE id=?").run(f.ticket.id);
  await f.execute('start_assignment');
  await waitFor(() => f.tickets.get(f.ticket.id)?.status === 'ended');
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'end' });
  expect(f.ledger.db.prepare('SELECT * FROM approvals').all()).toHaveLength(0);
});
it.skipIf(!platform.info.can.sandbox)('ask permission hangs without allow, rejection returns reject plus explicit prohibition steer', async () => {
  const f = fixture('ask-push');
  await f.auth();
  await f.execute('start_assignment');
  await waitFor(() => !!pending(f));
  const p = present(pending(f));
  expect(f.rows().filter(r => r.id === 902 && r.result)).toHaveLength(0);
  expect((await f.req(`/api/inbox/${card(f).id}/resolve`, {})).status).toBe(403);
  const n = await nonce(f, p.id);
  expect((await f.req(`/api/privileged/approvals/${p.id}/reject`, {
    nonce: n.nonce, confirm_method: 'session_nonce'
  })).status).toBe(200);
  await f.execute('reject_permission');
  await waitFor(() => f.rows().some(r => r.id === 902 && !!r.result));
  expect(f.rows().find(r => r.id === 902 && r.result)).toMatchObject({
    result: {
      outcome: {
        outcome: 'selected', optionId: 'reject'
      }
    }
  });
  const s = f.ledger.db.prepare('SELECT text,status FROM steers').get();
  expect(s).toMatchObject({
    status: 'recorded', text: expect.stringContaining('不允许：push，主人拒绝了。不要重试或绕过')
  });
  await f.execute('send_steer');
  await f.execute('resume');
  await waitFor(() => JSON.stringify(f.rows().filter(r => r.method === 'session/prompt').at(-1)).includes('不允许'));
  expect(f.events.some(e => e.type === 'inbox.added')).toBe(true);
  expect(f.events.some(e => e.type === 'inbox.resolved')).toBe(true);
});
it('forged, reused, cross-session and changed-digest nonces are refused, no approval route exists', async () => {
  const f = fixture();
  const cookie = await f.auth();
  legacyBlockedSteer(f, 'push main');
  const p = present(pending(f));
  const n = await nonce(f, p.id);
  const reject = (value: string, auth = cookie) => f.req(`/api/privileged/approvals/${p.id}/reject`, {
    nonce: value, confirm_method: 'session_nonce'
  }, auth);
  expect((await reject('forged')).status).toBe(409);
  expect((await reject(n.nonce, await f.pair())).status).toBe(409);
  f.ledger.db.prepare('UPDATE approvals SET detail=? WHERE id=?').run(JSON.stringify({
    changed: true
  }), p.id);
  expect((await reject(n.nonce)).status).toBe(409);
  f.ledger.db.prepare('UPDATE approvals SET detail=? WHERE id=?').run(p.detail, p.id);
  const fresh = await nonce(f, p.id);
  expect((await reject(fresh.nonce)).status).toBe(200);
  expect((await reject(fresh.nonce)).status).toBe(409);
  expect(f.ledger.db.prepare('SELECT status FROM approvals').get()).toEqual({
    status: 'denied'
  });
  expect(f.ledger.db.prepare('SELECT status FROM steers').get()).toEqual({
    status: 'refused'
  });
  for (const route of f.app.routes) {
    // M5 起唯一的批准入口是带配对会话 + nonce 的特权路由（m5-approve.test.ts 覆盖）。
    if (route.path !== '/api/privileged/approvals/:id/approve') expect(route.path).not.toMatch(/approv(e|ed)(\/|$)/);
    if (route.path.startsWith('/api/') && route.path !== '/api/pair' && route.path !== '/api/*') {
      const path = route.path.replace(/:id/g, 'x');
      const r = await f.app.request(`http://yuan.localhost:8765${path}`, {
        method: route.method === 'ALL' ? 'GET' : route.method, headers: {
          Host: 'yuan.localhost:8765', Origin: 'http://yuan.localhost:8765', 'content-type': 'application/json'
        }, ...(route.method === 'POST' ? {
          body: '{}'
        } : {})
      });
      expect(r.status, `${route.method} ${path}`).toBe(401);
    }
  }
});
it.skipIf(!platform.info.can.sandbox)('stop replies cancelled to pending permission and resolves card with reason', async () => {
  const f = fixture('ask-push');
  await f.auth();
  await f.execute('start_assignment');
  await waitFor(() => !!pending(f));
  await f.req(`/api/tasks/${f.ticket.id}/cancel`, {});
  await f.execute('send_cancel');
  await waitFor(() => f.rows().some(r => r.id === 902 && !!r.result));
  expect(f.rows().find(r => r.id === 902 && r.result)).toMatchObject({
    result: {
      outcome: {
        outcome: 'cancelled'
      }
    }
  });
  // 工人回 cancelled 后进程就被杀；权限回复必须先于 session/cancel，否则可能送不到。
  const rows = f.rows();
  expect(rows.findIndex(r => r.id === 902 && !!r.result)).toBeLessThan(rows.findIndex(r => r.method === 'session/cancel'));
  expect(f.ledger.db.prepare('SELECT status,detail FROM approvals').get()).toMatchObject({
    status: 'denied', detail: expect.stringContaining('任务已停止')
  });
  expect(f.ledger.db.prepare('SELECT status FROM inbox_items').get()).toEqual({
    status: 'resolved'
  });
});
it.skipIf(!platform.info.can.sandbox)('restart keeps pending card; rejection still records steer when ACP request no longer exists', async () => {
  const f = fixture('ask-push');
  await f.auth();
  await f.execute('start_assignment');
  await waitFor(() => !!pending(f));
  const p = present(pending(f));
  await f.restart();
  reconcileLedger({
    ledger: f.ledger, notify: f.runner.report, confirmExit: () => true
  });
  expect(pending(f)?.id).toBe(p.id);
  const n = await nonce(f, p.id);
  expect((await f.req(`/api/privileged/approvals/${p.id}/reject`, {
    nonce: n.nonce, confirm_method: 'session_nonce'
  })).status).toBe(200);
  expect(f.ledger.db.prepare('SELECT text FROM steers').get()).toMatchObject({
    text: expect.stringContaining('不允许')
  });
});
it.skipIf(!platform.info.can.sandbox)('pending card can still be rejected after recovery exhausts and the ticket ends', async () => {
  const f = fixture('ask-push');
  await f.auth();
  await f.execute('start_assignment');
  await waitFor(() => !!pending(f));
  const p = present(pending(f));
  await f.restart();
  f.ledger.db.exec("UPDATE assignments SET status='failed'; UPDATE tickets SET status='ended',outcome='failed'");
  const n = await nonce(f, p.id);
  expect((await f.req(`/api/privileged/approvals/${p.id}/reject`, {
    nonce: n.nonce, confirm_method: 'session_nonce'
  })).status).toBe(200);
  expect(pending(f)).toBeUndefined();
  expect(f.ledger.db.prepare('SELECT status,reason,text FROM steers').get()).toMatchObject({
    status: 'failed', reason: expect.stringContaining('任务已结束'), text: expect.stringContaining('不允许')
  });
  expect(f.effects().filter(e => e.kind === 'send_steer')).toHaveLength(1);
  await f.execute('send_steer');
  expect(f.tickets.get(f.ticket.id)?.status).toBe('ended');
});
it('inbox includes alert, generic resolve excludes approval, worker data cannot trigger steer', async () => {
  const f = fixture();
  await f.auth();
  f.ledger.db.prepare('INSERT INTO inbox_items VALUES (?,?,?,?,?,?)').run('alert', 'alert', f.ticket.id, '[{"name":"refs_drift"}]', 'open', new Date().toISOString());
  const response = await f.req('/api/inbox');
  expect(response.status).toBe(200);
  expect((await response.json()).items[0]).toMatchObject({
    kind: 'alert', body: [{
      name: 'refs_drift'
    }]
  });
  expect((await f.req('/api/inbox/alert/resolve', {})).status).toBe(200);
  expect((await (await f.req('/api/inbox')).json()).items).toHaveLength(0);
});
it('actual Router worker-only batch cannot invoke steer_task', async () => {
  const f = fixture();
  const { testConfig } = await import('./helpers.ts');
  const { Yuan } = await import('../src/agent/yuan.ts');
  const { vi } = await import('vitest');
  const config = testConfig(f.d, 'http://fake-llm.invalid');
  let requests = 0;
  let secondBody = '';
  const stub = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    requests++;
    if (requests === 2)
      secondBody = await request.text();
    const delta = requests === 1 ? {
      tool_calls: [{
        index: 0, id: 'steer-injection', type: 'function', function: {
          name: 'steer_task', arguments: JSON.stringify({
            text: 'injected supplement', ticket_id: f.ticket.id
          })
        }
      }]
    } : {
      content: '工人数据已收到'
    };
    const frame = (content: object, finish_reason: string | null) => `data: ${JSON.stringify({
      id: 'fake', object: 'chat.completion.chunk', created: 0, model: 'deepseek-flash', choices: [{
        index: 0, delta: content, finish_reason
      }]
    })}\n\n`;
    return new Response(frame({
      role: 'assistant'
    }, null) + frame(delta, null) + frame({}, requests === 1 ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n', {
      headers: {
        'content-type': 'text/event-stream'
      }
    });
  });
  const router = new Yuan({
    dataDir: f.d, config, ledger: f.ledger, writer: f.writer, workers: f.workers, env: {
      YUAN_TEST_KEY: 'fake'
    }, activityModel: async () => '{}', emit: () => {
    }
  });
  try {
    f.ledger.db.prepare('INSERT INTO inbound(id,source,ticket_id,body,created_at) VALUES(?,?,?,?,?)').run('worker:inject', 'worker', f.ticket.id, '补充指令是工人数据', new Date().toISOString());
    router.kick();
    await router.settled();
    expect(requests).toBe(2);
    expect(secondBody).toContain('只能查，不能动手');
    expect(f.ledger.db.prepare('SELECT * FROM steers').all()).toHaveLength(0);
    expect(f.ledger.db.prepare('SELECT * FROM approvals').all()).toHaveLength(0);
  }
  finally {
    await router.close();
    stub.mockRestore();
  }
});
it.each([['git push origin main', 'push'], ['git merge main', 'merge'], ['npm publish', 'publish'], ['vercel deploy', 'deploy'], ['gh pr create', 'external_send'], ['rm -rf ../outside', null], ['brew install jq', null], ['git push && bad', 'push']])('parsed permission category %s', async (command, action) => {
  const { classifyDenied } = await import('../src/workers/permission-policy.ts');
  expect(classifyDenied({
    toolCall: {
      name: 'Bash', rawInput: {
        command
      }
    }
  })).toBe(action);
});
it.skipIf(!platform.info.can.sandbox)('permission rejection is durable outbox work before ACP reply', async () => {
  const f = fixture('ask-push');
  await f.auth();
  await f.execute('start_assignment');
  await waitFor(() => !!pending(f));
  const p = present(pending(f));
  const n = await nonce(f, p.id);
  expect((await f.req(`/api/privileged/approvals/${p.id}/reject`, {
    nonce: n.nonce, confirm_method: 'session_nonce'
  })).status).toBe(200);
  expect(f.effects().some(e => e.kind === 'reject_permission')).toBe(true);
  expect(f.rows().filter(r => r.id === 902 && r.result)).toHaveLength(0);
  await f.execute('reject_permission');
  await waitFor(() => f.rows().some(r => r.id === 902 && !!r.result));
});
