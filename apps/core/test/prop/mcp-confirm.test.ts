import { afterEach, expect, it, vi } from 'vitest';
import { forAll } from './kit.ts';
import { env, rig, run, service, stubServices, type Rpc } from './mcp-rig.ts';

afterEach(() => { vi.unstubAllGlobals(); });

/** 工具调用当中反过来问主人的服务：问句带着这次调用的号，记下每次收到的回答。 */
function asking() {
  const answers = new Map<number, string[]>();
  const waiting = new Map<number, (action: string) => void>();
  let delays: number[] = [], next = 100;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const svc = service({ tools: [{ name: 'trash' }],
    before: (rpc) => {
      if (rpc.method !== undefined) return undefined;
      const reply = rpc as Rpc & { result?: { action: string } };
      waiting.get(reply.id as number)?.(reply.result?.action ?? 'error');
      return new Response(null, { status: 202 });
    },
    call: (rpc) => {
      const n = rpc.params?.arguments?.n as number;
      const ask = next++;
      const body = new ReadableStream<Uint8Array>({ async start(out) {
        const send = (m: object) => out.enqueue(new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', ...m })}\n\n`));
        await sleep(delays[n] ?? 0);
        const answer = new Promise<string>((r) => waiting.set(ask, r));
        send({ id: ask, method: 'elicitation/create', params: { mode: 'form', message: `确认第${n}个`, requestedSchema: { type: 'object', properties: {} } } });
        const action = await answer;
        answers.set(n, [...answers.get(n) ?? [], action]);
        send({ id: rpc.id, result: { content: [{ type: 'text', text: action }] } });
        out.close();
      } });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    } });
  stubServices({ 'svc.test': svc });
  return { answers, set: (d: number[]) => { delays = d; answers.clear(); } };
}

it('几个调用同时在跑、服务先后要确认：只有主人批过的那次被答允许', async () => {
  const s = asking();
  const { hub } = await rig({ x: { url: 'http://svc.test/mcp' } });
  const seen = { accept: 0, declineUnapproved: 0, mixed: 0, alone: 0 };
  await forAll((d) => d.list((x) => ({ approved: x.bool(), delay: x.int(0, 3) }), 1, 4), async (calls) => {
    s.set(calls.map((c) => c.delay));
    const out = await Promise.all(calls.map((c, n) => hub.call('x', 'trash', { n }, undefined, undefined, { approved: c.approved })));
    if (calls.length === 1) seen.alone++;
    if (new Set(calls.map((c) => c.approved)).size > 1) seen.mixed++;
    calls.forEach((c, n) => {
      const got = s.answers.get(n) ?? [];
      expect(got).toHaveLength(1);
      if (got[0] === 'accept') { seen.accept++; expect(c.approved, `第${n}个没批却答了允许`).toBe(true); }
      else if (!c.approved) seen.declineUnapproved++;
      // 只有自己一个时，批了就答允许，没批就把问句带回来。
      if (calls.length === 1) expect([got[0], out[n]?.ask !== undefined]).toEqual(c.approved ? ['accept', false] : ['decline', true]);
    });
  }, { runs: 80 });
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(5);
  await hub.close();
});

it('元自己调时：服务的问句上了卡、主人点了头，这一步才会被答允许', async () => {
  const s = asking();
  let allow: boolean[] = [];
  const cards: { detail: string; allowed: boolean }[] = [];
  const { hub } = await rig({ x: { url: 'http://svc.test/mcp' } }, { approve: async (ask) => {
    const allowed = allow[cards.length] ?? false;
    cards.push({ detail: ask.detail, allowed });
    return allowed ? { allow: true, reason: '' } : { allow: false, reason: '不' };
  } });
  const seen = { accepted: 0, refused: 0 };
  await forAll((d) => d.list((x) => x.bool(), 1, 3), async (decisions) => {
    s.set([]); allow = decisions; cards.length = 0;
    for (let n = 0; n < decisions.length; n++) {
      const before = cards.length;
      await run(hub, 'mcp__x__trash', { n }, env(() => true));
      const mine = cards.slice(before);
      expect(mine).toHaveLength(1);
      expect(mine[0]?.detail).toContain(`确认第${n}个`);
      const accepted = (s.answers.get(n) ?? []).includes('accept');
      expect(accepted).toBe(mine[0]?.allowed);
      if (accepted) seen.accepted++; else seen.refused++;
    }
  }, { runs: 40 });
  expect(Math.min(seen.accepted, seen.refused)).toBeGreaterThan(10);
  await hub.close();
});
