import { expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { fixture } from '../../../core/test/m3-fixture.ts';
import { useBoardRead } from '../../src/board/use-core-data.ts';
import { renderHook } from '../intro-harness.ts';
import { everyOne, product } from '../../../core/test/prop/kit.ts';

it('看板读写口发出的写请求，带不带正文、带不带别的头，都带着 JSON 类型头', () => {
  const sent: RequestInit[] = [];
  vi.stubGlobal('fetch', (_path: string, init: RequestInit) => { sent.push(init); return Promise.resolve(new Response('{}')); });
  const { read } = renderHook(() => useBoardRead(() => {}, false)).result;
  const n = everyOne(product(['POST', 'PUT', 'PATCH', 'DELETE'], [undefined, '{}', ''], [undefined, {}, { 'x-other': '1' }, { 'Content-Type': 'application/json' }, new Headers({ a: 'b' })]), ([method, body, headers]) => {
    void read('/api/x', { method, ...(body !== undefined && { body }), ...(headers && { headers }) });
    const got = new Headers(sent.at(-1)?.headers);
    expect(got.get('content-type')).toBe('application/json');
    for (const [k, v] of new Headers(headers)) expect(got.get(k)).toBe(v);
  });
  expect(n).toBe(60);
  vi.unstubAllGlobals();
});

it('元的每一个写接口，看板不带正文去叫也不会因为类型头被拒', async () => {
  const f = fixture();
  await f.auth();
  const cookie = await f.pair();
  const origin = 'http://yuan.localhost:8765';
  const app = f.app;
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers); headers.set('host', 'yuan.localhost:8765'); headers.set('origin', origin); headers.set('cookie', cookie);
    return app.request(`${origin}${path}`, { ...init, headers });
  });
  const { read } = renderHook(() => useBoardRead(() => {}, false)).result;
  const routes = [...new Map(app.routes.filter(r => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method) && r.path.startsWith('/api/') && !r.path.includes('*'))
    .map(r => [`${r.method} ${r.path}`, r])).values()];
  let refusedWithout = 0;
  for (const { method, path } of routes) {
    const url = path.replace(/:[^/]+(\{[^}]*\})?\??/g, 'x');
    // 对照：同一个接口不经看板、不带头地叫，core 是真会拒的。
    const bare = await app.request(`${origin}${url}`, { method, headers: { host: 'yuan.localhost:8765', origin, cookie } });
    if (bare.status === 415) refusedWithout++;
    expect((await read(url, { method })).status, `${method} ${path}`).not.toBe(415);
  }
  expect(routes.length).toBeGreaterThan(30);
  expect(refusedWithout).toBeGreaterThan(30);
  vi.unstubAllGlobals();
}, 20_000);
