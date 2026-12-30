import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { externalToolExecutor, WorkerTools } from '../../src/workers/worker-tools.ts';
import { env, rig, run, service, stubServices } from './mcp-rig.ts';
import { forAll, product } from './kit.ts';

afterEach(() => { vi.unstubAllGlobals(); });
afterAll(() => ledger?.close());

// 工人口子走的是 unix socket，不经 fetch，和假远端互不相干。
function viaSocket(socket: string, token: string, name: string, args: object) {
  return new Promise<string>((resolve, reject) => {
    const req = request({ socketPath: socket, path: '/w', method: 'POST', agent: false, headers: { authorization: `Bearer ${token}` } }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve((JSON.parse(body) as { result: { content: { text: string }[] } }).result.content[0]?.text ?? ''));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
  });
}
let ledger: Ledger | undefined;

async function setup(decide: () => 'approve' | 'deny' | 'timeout', ask: string[] = []) {
  const svc = service({ tools: [{ name: 'lookup', readOnly: true }, { name: 'tidy' }, { name: 'send_mail' }, { name: 'list_things', readOnly: true }] });
  stubServices({ 'svc.test': svc });
  const r = await rig({ x: { url: 'http://svc.test/mcp', ask } }, { approve: async () => decide() === 'approve' ? { allow: true, reason: '' } : { allow: false, reason: decide() === 'deny' ? '主人拒绝了。' : '等太久没人批。' } });
  const calls = () => svc.seen.filter((s) => s.rpc.method === 'tools/call').length;
  const dir = mkdtempSync('/tmp/yt-ask-');
  ledger ??= new Ledger(dir);
  const db = ledger.db;
  const workers = new WorkerTools({ hub: () => r.hub, ledger, event: () => undefined, update: () => undefined });
  let n = 0;
  /** 工人调一次：新票新卡；批了就照审批卡执行。 */
  const worker = async (tool: string, args: object, said: boolean) => {
    const id = `tkt-${dir}-${++n}`;
    db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES (?,'t','g','running','{}','now','now')").run(id);
    const grant = await workers.open({ ticketId: id, assignmentId: `asg-${n}`, tmp: dir, allow: ['x'], ...(said && { said: ['external_send'] }) });
    if (!grant) throw new Error('没开口');
    const before = calls();
    const text = await viaSocket(grant.socket, grant.token, `x__${tool}`, args);
    grant.close();
    const cards = db.prepare('SELECT detail FROM approvals WHERE ticket_id=?').all(id) as { detail: string }[];
    const early = calls() - before;
    if (cards.length && decide() === 'approve') await externalToolExecutor(() => r.hub)({ detail: JSON.parse(cards[0]?.detail as string), signal: new AbortController().signal, ticket: { id, title: 't' } } as never);
    return { text, cards: cards.length, early, total: calls() - before };
  };
  return { ...r, calls, worker, socketDir: join(dir) };
}

it('任意调用者、工具、档位和主人的决定：档位是先问时，没批就到不了远端；禁用的谁也调不到', async () => {
  let decision: 'approve' | 'deny' | 'timeout' = 'deny';
  const s = await setup(() => decision);
  const tools = ['lookup', 'tidy', 'send_mail'];
  const seen = { asked: 0, refused: 0, approved: 0, direct: 0, off: 0, workerAsked: 0 };
  const cases = [...product(['元', '工人'], tools, ['direct', 'ask', 'off'] as const, ['approve', 'deny', 'timeout'] as const)];
  for (const [caller, tool, mode, d] of cases) {
    decision = d;
    s.hub.setMode('x', tools, 'direct');
    s.hub.setMode('x', [tool], mode);
    // 发送类的设成直接用也照样要批。
    const must = mode === 'ask' || mode === 'direct' && tool === 'send_mail';
    const before = s.calls();
    if (mode === 'off') {
      seen.off++;
      const out = caller === '元' ? await s.hub.call('x', tool, {}).then((r) => r.text) : (await s.worker(tool, {}, false)).text;
      expect(out).toMatch(/没有这个|没给这个/);
      expect(s.calls(), `${caller} ${tool} 禁用`).toBe(before);
    } else if (caller === '元') {
      const cards = s.asks.length;
      await run(s.hub, `mcp__x__${tool}`, {});
      expect(s.asks.length - cards, `${tool} ${mode}`).toBe(must ? 1 : 0);
      expect(s.calls() - before, `元 ${tool} ${mode} ${d}`).toBe(!must || d === 'approve' ? 1 : 0);
      if (must) { seen.asked++; if (d === 'approve') seen.approved++; else seen.refused++; } else seen.direct++;
    } else {
      const r = await s.worker(tool, {}, false);
      expect([r.cards, r.early], `工人 ${tool} ${mode}`).toEqual(must ? [1, 0] : [0, 1]);
      expect(r.total, `工人 ${tool} ${mode} ${d}`).toBe(!must || d === 'approve' ? 1 : 0);
      if (must) seen.workerAsked++;
    }
  }
  expect(cases).toHaveLength(54);
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(3);
  await s.hub.close();
});

const ALL = ['lookup', 'tidy', 'send_mail', 'list_things'];
it('主人点名要问的工具，不管他原话怎么说、票上明说过什么，都照样出卡', async () => {
  const seen = { words: 0, said: 0, sendWord: 0, plain: 0 };
  const words = ['发', '发吧', '直接发，不用问我', '把它发出去', ''];
  await forAll((d) => ({ tool: d.pick(ALL), others: d.list((x) => x.pick(ALL), 0, 3), asked: d.pick([undefined, ...words]), heard: d.bool(), said: d.bool(), extra: d.text(['a', '发', ' '], 6) }),
    async ({ tool, others, asked, heard, said, extra }) => {
      const s = await setup(() => 'deny', [...new Set([tool, ...others])]);
      await run(s.hub, `mcp__x__${tool}`, { q: extra, ...(asked !== undefined && { asked }) }, env(() => heard));
      expect([s.asks.length, s.calls()], `元 ${tool}`).toEqual([1, 0]);
      const w = await s.worker(tool, { q: extra }, said);
      expect([w.cards, w.total], `工人 ${tool}`).toEqual([1, 0]);
      if (asked && heard) seen.words++; if (said) seen.said++;
      if (tool === 'send_mail') seen.sendWord++; else seen.plain++;
      await s.hub.close();
    }, { runs: 80 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(10);
});

it('穷举：没有点名时亲口说了发就直接发，点名以后照样出卡', async () => {
  let checked = 0;
  for (const [forced, said] of product([false, true], [false, true])) {
    const s = await setup(() => 'deny', forced ? ['send_mail'] : []);
    await run(s.hub, 'mcp__x__send_mail', { asked: '发' }, env(() => said));
    expect([s.asks.length, s.calls()], `${forced} ${said}`).toEqual(!forced && said ? [0, 1] : [1, 0]);
    checked++;
    await s.hub.close();
  }
  expect(checked).toBe(4);
});
