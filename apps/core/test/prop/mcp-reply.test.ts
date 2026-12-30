import { afterEach, expect, it, vi } from 'vitest';
import { forAll } from './kit.ts';
import { rig, service, stubServices } from './mcp-rig.ts';

afterEach(() => { vi.unstubAllGlobals(); });

it('服务返回任意组合的内容，模型拿到的文字里有每段文字和链接，没有二进制原文', async () => {
  let reply: object = {};
  const svc = service({ call: () => reply });
  stubServices({ 'svc.test': svc });
  const { hub } = await rig({ x: { url: 'http://svc.test/mcp' } });
  const seen = { text: 0, image: 0, textResource: 0, blob: 0, link: 0, structured: 0 };
  let n = 0;
  await forAll((d) => {
    const tag = () => `【${d.int(0, 1e6)}】`;
    const parts = d.list((x) => {
      const kind = x.pick(['text', 'image', 'textResource', 'blob', 'link'] as const);
      const mark = tag();
      const uri = `file:///r/${x.int(0, 1e6)}`;
      const base64 = Buffer.alloc(x.int(30, 3000), x.int(1, 250)).toString('base64');
      return { kind, mark, uri, base64 };
    }, 0, 4);
    return { parts, structured: d.bool() ? { 温度: d.int(0, 1e6) } : undefined };
  }, async ({ parts, structured }) => {
    reply = { content: parts.map(({ kind, mark, uri, base64 }) => kind === 'text' ? { type: 'text', text: mark }
      : kind === 'image' ? { type: 'image', data: base64, mimeType: 'image/png' }
      : kind === 'textResource' ? { type: 'resource', resource: { uri, mimeType: 'text/plain', text: mark } }
      : kind === 'blob' ? { type: 'resource', resource: { uri, blob: base64 } }
      : { type: 'resource_link', uri, name: mark, description: `说明${mark}` }), ...(structured && { structuredContent: structured }) };
    const r = await hub.call('x', 'echo', {});
    n++;
    expect(r.isError).toBe(false);
    for (const { kind, mark, uri, base64 } of parts) {
      seen[kind]++;
      if (kind === 'text' || kind === 'textResource' || kind === 'link') expect(r.text).toContain(mark);
      if (kind === 'textResource' || kind === 'blob' || kind === 'link') expect(r.text).toContain(uri);
      expect(r.text).not.toContain(base64);
    }
    expect(r.images ?? []).toHaveLength(parts.filter((p) => p.kind === 'image').length);
    if (structured && parts.every((p) => p.kind === 'image')) { seen.structured++; expect(r.text).toContain(String(structured.温度)); }
    if (parts.some((p) => p.kind !== 'image') || structured) expect(r.text.trim()).not.toBe('');
  }, { runs: 200 });
  expect(n).toBe(200);
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(10);
  await hub.close();
});

// 按 HTTP 规定造对方的报错页：状态码、内容类型、网页长度随便组。
it('对方回任意报错页：给主人看的原因没有网页原文且有长度上限，原文进日志', async () => {
  let page = { status: 500, type: 'text/html', body: '' };
  const svc = service({ before: () => new Response(page.body, { status: page.status, headers: { 'content-type': page.type } }) });
  stubServices({ 'svc.test': svc });
  const statuses = [400, 402, 404, 405, 409, 418, 429, 500, 502, 503, 504, 599];
  const bodies = ['<html><body>nginx-broke</body></html>', `<!DOCTYPE html>${'<div class="x">nginx-broke 出错了</div>'.repeat(200)}`, `nginx-broke ${'长'.repeat(5000)}`];
  const types = ['text/html', 'text/plain', 'application/json'];
  let n = 0;
  for (const status of statuses) {
    for (const [i, body] of bodies.entries()) {
      page = { status, body, type: types[(i + status) % 3] as string };
      const { hub, logs } = await rig({ x: { url: 'http://svc.test/mcp' } });
      const why = hub.servers()[0]?.why ?? '';
      expect(why, `${status}`).toBeTruthy();
      expect(why).not.toMatch(/<|nginx-broke/);
      expect(why.length).toBeLessThanOrEqual(200);
      expect(logs.find((l) => l.type === 'mcp_server_failed')?.raw).toContain('nginx-broke');
      await hub.close();
      n++;
    }
  }
  expect(n).toBe(36);
});

const CODES = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID'];

it('任意网络层失败，添加和整组登录报的都带真原因，不归因于授权元数据', async () => {
  let code = '';
  const client = { fields: [{ id: 'client_id', label: 'ID' }], link: { label: '开', url: 'https://a.test' } };
  const grouped = ['m1', 'm2'].map((id) => ({ id, name: id, blurb: id, category: '甲', url: `https://${id}.test/mcp`, client: { ...client, group: { id: 'g', name: '组' } } }));
  let n = 0;
  for (code of CODES) {
    const { hub } = await rig({}, { catalog: grouped });
    vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed', { cause: { code, message: `底层：${code}` } }); });
    const [added] = await hub.add([{ name: 'w', spec: { url: 'https://w.test/mcp', headers: {} } }]);
    const group = await hub.connect('g', { client: { client_id: 'c' } });
    for (const [at, why] of [['添加', added?.why], ['整组', group.why]] as const) {
      expect(why, `${at} ${code}`).toContain(code);
      expect(why).not.toMatch(/metadata|元数据/i);
      n++;
    }
    await hub.close();
  }
  expect(n).toBe(CODES.length * 2);
});

// 自备客户端、不分组的那家：查元数据全失败时照样拼出一个猜的授权页让主人去开。
it.fails('连不上对方时单家自备客户端也报错，不给猜的授权页 https://s.test/authorize', async () => {
  const client = { fields: [{ id: 'client_id', label: 'ID' }], link: { label: '开', url: 'https://a.test' } };
  const { hub } = await rig({}, { catalog: [{ id: 's', name: '单', blurb: 's', category: '甲', url: 'https://s.test/mcp', client }] });
  vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); });
  const r = await hub.connect('s', { client: { client_id: 'c' } });
  await hub.close();
  expect(r.url).toBeUndefined();
  expect(r.why).toContain('ECONNREFUSED');
});
