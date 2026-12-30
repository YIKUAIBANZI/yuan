import { afterEach, expect, it, vi } from 'vitest';
import { statelessTransport } from '../../src/agent/mcp-stateless.ts';
import { forAll } from './kit.ts';
import { rig, run, service, stubServices, type Rpc } from './mcp-rig.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const HOST = 'gmailmcp.googleapis.com';
const gmail = (approve: () => boolean) => rig({ gmail: { url: `https://${HOST}/mcp/v1`, oauth: true } }, {
  secrets: { 'mcp-gmail': JSON.stringify({ tokens: { access_token: 't', token_type: 'Bearer' } }) },
  approve: async () => (approve() ? { allow: true, reason: '' } : { allow: false, reason: '不' }),
});
type Kind = 'complete' | 'input' | 'http' | 'rpc';

it('服务怎么回都一样：最多续交一次，参数和状态原样，只答本次允许，出错不重来', async () => {
  let script: Kind[] = [], choices: string[] = [], allow = false, state = '';
  const sent: Rpc[] = [];
  const svc = service({ tools: [{ name: 'trash_thread' }], call: (rpc) => {
    sent.push(rpc);
    const kind = script[sent.length - 1] ?? 'complete';
    if (kind === 'http') return new Response('坏了', { status: 500 });
    if (kind === 'rpc') return Response.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32603, message: '坏了' } });
    if (kind === 'complete') return { resultType: 'complete', content: [{ type: 'text', text: '做完' }] };
    return { resultType: 'input_required', requestState: state, inputRequests: { approval_choice: { method: 'elicitation/create', params: { mode: 'form', message: '删吗', requestedSchema: {
      type: 'object', required: ['approval_choice'], properties: { approval_choice: { type: 'string', enum: choices, default: choices[0] } } } } } } };
  } });
  stubServices({ [HOST]: svc });
  const { hub } = await gmail(() => allow);
  const seen = { continued: 0, refused: 0, again: 0, error: 0, declined: 0 };
  await forAll((d) => ({ script: [d.pick(['complete', 'input', 'input', 'input', 'http', 'rpc'] as const), d.pick(['complete', 'input', 'input', 'input', 'http', 'rpc'] as const), d.pick(['complete', 'input'] as const), d.pick(['complete', 'input'] as const)] as Kind[],
    choices: d.pick([['ALLOW_TOOL_ALWAYS', 'ALLOW_ONCE', 'DENY_ONCE'], ['ALLOW_ONCE'], ['ALLOW_TOOL_ALWAYS', 'DENY_ONCE']]), approved: d.bool(), viaTool: d.bool(), state: d.text(['{', '"', 'a', '汉', ' ', '\\'], 8) || 's', thread: d.text(['a', '1', '/'], 6) }), async (c) => {
    script = c.script; choices = c.choices; allow = c.approved; state = c.state; sent.length = 0;
    // 工具入口：主人批了才会带着批准再调一次；直接调：批准由调用方给。
    const out = await (c.viaTool ? run(hub, 'mcp__gmail__trash_thread', { threadId: c.thread })
      : hub.call('gmail', 'trash_thread', { threadId: c.thread }, undefined, undefined, { approved: c.approved }).then((r) => r.text)).catch((e: unknown) => `抛：${String(e)}`);
    const continued = sent.filter((r) => r.params?.requestState !== undefined);
    expect(continued.length).toBeLessThanOrEqual(1);
    // 表里没有「本次允许」时拒掉也要续交一次告诉服务；能答允许的，没批就不续。
    if (!c.approved && c.choices.includes('ALLOW_ONCE')) expect(continued).toHaveLength(0);
    for (const r of sent) expect([r.params?.name, r.params?.arguments]).toEqual(['trash_thread', { threadId: c.thread }]);
    // 一轮是「问」加上至多一次续交；工具入口批了以后从头再来一轮。
    const rounds = c.viaTool && c.approved && c.script[0] === 'input' ? 2 : 1;
    expect(sent.length).toBeLessThanOrEqual(rounds + continued.length);
    if (c.script[0] === 'http' || c.script[0] === 'rpc') { seen.error++; expect(sent).toHaveLength(1); expect(out).toContain('抛'); }
    if (continued.length) {
      seen.continued++;
      const last = continued[0] as Rpc;
      expect(last).toBe(sent.at(-1));
      expect(last.params?.requestState).toBe(c.state);
      const answer = (last.params?.inputResponses as Record<string, { action: string; content?: object }>).approval_choice;
      if (c.choices.includes('ALLOW_ONCE')) expect(answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
      else { seen.declined++; expect(answer).toEqual({ action: 'decline' }); }
      if (c.script[sent.length - 1] === 'input') { seen.again++; expect(out).toContain('再次要求确认'); }
      if (!c.approved) expect(answer?.action).toBe('decline');
    } else if (c.script[0] === 'input') seen.refused++;
  }, { runs: 250 });
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(5);
  await hub.close();
});

it('任意并发的调用：每个请求的路由头和自己的请求体一致，都带协议元数据', async () => {
  let delays: number[] = [], at = 0;
  const names = ['search_threads', 'get_thread', 'list_labels', 'list_drafts'];
  const svc = service({ tools: names.map((name) => ({ name, readOnly: true })), call: () => ({ resultType: 'complete', content: [{ type: 'text', text: 'ok' }] }),
    before: async () => { const ms = delays[at++] ?? 0; if (ms) await new Promise((r) => setTimeout(r, ms)); return undefined; } });
  stubServices({ [HOST]: svc });
  const { hub } = await gmail(() => false);
  let calls = 0;
  await forAll((d) => ({ calls: d.list((x) => x.pick(names), 2, 6), delays: d.list((x) => x.int(0, 2), 0, 6) }), async (c) => {
    delays = c.delays; at = 0;
    await Promise.all(c.calls.map((n) => hub.call('gmail', n, {})));
    calls += c.calls.length;
  }, { runs: 40 });
  expect(calls).toBeGreaterThan(100);
  expect(svc.seen.length).toBeGreaterThan(calls);
  expect(svc.seen.slice(0, 2).map((s) => s.rpc.method)).toContain('server/discover');
  for (const { rpc, headers } of svc.seen) {
    expect(headers.get('mcp-method')).toBe(rpc.method);
    expect(headers.get('mcp-name')).toBe(rpc.method === 'tools/call' ? rpc.params?.name : null);
    expect(headers.get('mcp-protocol-version')).toBe('2026-07-28');
    if (rpc.id !== undefined) expect(rpc.params?._meta).toMatchObject({ 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } } });
  }
  await hub.close();
});

it('要登录时发出去的 OAuth 请求不带路由头，同时在发的 RPC 照带', async () => {
  const url = 'https://gmailmcp.googleapis.com/mcp/v1';
  let oauth = 0, rpcs = 0;
  await forAll((d) => d.list((x) => ({ method: x.pick(['tools/call', 'tools/list', 'server/discover']), name: x.pick(['a', 'b']), unauthorized: x.bool() }), 1, 4), async (messages) => {
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const to = String(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers);
      if (to === url) {
        const rpc = JSON.parse(init?.body as string) as { id: number; method: string; params: { name?: string } };
        rpcs++;
        expect(headers.get('mcp-method')).toBe(rpc.method);
        expect(headers.get('mcp-name')).toBe(rpc.method === 'tools/call' ? rpc.params.name : null);
        return messages[rpc.id]?.unauthorized ? new Response(null, { status: 401 }) : new Response(null, { status: 202 });
      }
      oauth++;
      expect([headers.get('mcp-method'), headers.get('mcp-name'), headers.get('accept-language')], to).toEqual([null, null, null]);
      if (to.includes('oauth-protected-resource')) return Response.json({ resource: url, authorization_servers: ['https://auth.test'] });
      if (to.includes('/.well-known/')) return Response.json({ issuer: 'https://auth.test', authorization_endpoint: 'https://auth.test/a', token_endpoint: 'https://auth.test/t', registration_endpoint: 'https://auth.test/r', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] });
      return Response.json({ client_id: 'c', redirect_uris: ['http://localhost/cb'] }, { status: 201 });
    };
    const transport = statelessTransport(new URL(url), { fetch, authProvider: { redirectUrl: 'http://localhost/cb', clientMetadata: { redirect_uris: ['http://localhost/cb'] },
      clientInformation: () => undefined, saveClientInformation: () => {}, tokens: () => undefined, saveTokens: () => {}, redirectToAuthorization: () => {}, saveCodeVerifier: () => {}, codeVerifier: () => 'v' } });
    await transport.start();
    await Promise.allSettled(messages.map((m, id) => transport.send({ jsonrpc: '2.0', id, method: m.method, params: m.method === 'tools/call' ? { name: m.name } : {} })));
    await transport.close();
  }, { runs: 60 });
  expect(oauth).toBeGreaterThan(30);
  expect(rpcs).toBeGreaterThan(60);
});
