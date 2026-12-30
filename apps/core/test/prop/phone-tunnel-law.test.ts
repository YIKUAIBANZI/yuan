import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createPairCode } from '../../src/pairing.ts';
import { tunnel } from '../../src/phone/tunnel.ts';
import { createCore } from '../../src/start.ts';
import { startFakeLLM } from '../fakes/fake-llm.ts';
import { fakeKeychain, present, saveConfig, testConfig } from '../helpers.ts';
import { forAll } from './kit.ts';

const closers: (() => unknown)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

/** 只有真删那两个接口收到空对象时会这么回。 */
const REACHED = /预览参数无效|确认方式无效/;

it('手机发来的任何写法的路径都到不了真删接口', async () => {
  const dataDir = join(mkdtempSync(join(tmpdir(), 'yuan-prop-tunnel-')), 'data');
  const llm = await startFakeLLM(); closers.push(() => llm.close());
  saveConfig(dataDir, testConfig(dataDir, llm.baseUrl));
  const core = await createCore({ dataDir, env: { PATH: process.env.PATH, YUAN_TEST_KEY: 'x' }, port: 0, output: () => {}, runSecurity: fakeKeychain().runSecurity });
  closers.push(() => core.close());
  const base = `http://yuan.localhost:${core.port}`;
  const paired = await fetch(`${base}/api/pair`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ code: createPairCode(dataDir).code }) });
  const cookie = present(present(paired.headers.get('set-cookie')).split(';')[0]);
  let done: ((r: { status: number; text: string }) => void) | undefined;
  const phone = tunnel({ send: (m) => { const r = m as { status: number; text?: string; data?: string }; done?.({ status: r.status, text: r.text ?? Buffer.from(r.data ?? '', 'base64').toString() }); }, drop: () => {} }, { base, cookie, rejected: () => {} });
  let id = 0;
  const viaPhone = (path: string) => new Promise<{ status: number; text: string }>((r) => { done = r; phone.receive({ id: ++id, method: 'POST', path, body: '{}' }); });
  const direct = async (path: string) => {
    const url = new URL(path, base); if (url.origin !== base) return '';
    return (await fetch(url, { method: 'POST', headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' }, body: '{}' })).text();
  };
  const word = (w: string) => [w, w, w, w, w, w, w.toUpperCase(), `%${w.charCodeAt(0).toString(16)}${w.slice(1)}`, `${w[0]}\t${w.slice(1)}`];
  const hops = ['', '', '', '', '', '', 'tasks/..%2F', 'inbox/..%2f', 'tasks/x/..%5c', 'tasks/../', 'tasks/%2e%2e/', 'inbox/%2E./', 'tasks/..%2F', 'tasks/..%5C', 'tasks\\..\\', 'sessions/x/../../', './', '/'];
  const seen = { reached: 0, refused: 0, passed: 0 };
  await forAll((d) => {
    const path = `${d.pick(['/api/', '/api/', '/api//', '\\api\\', 'api/', ' /api/', `${base}/api/`, '//yuan.localhost/api/', '/bot/../api/'])}${d.pick(word('privileged'))}${d.pick(['/', '/', '%2F', '\\', '//'])}${d.pick(hops)}${d.pick(word('memory'))}${d.pick(['/', '/', '%2f'])}${d.pick(['nonces', 'forget/abc', 'forget/%2e%2e', 'nonces/', 'nonces?x=/api/tasks', 'nonces#/../tasks'])}`;
    return path;
  }, async (path) => {
    const answer = await viaPhone(path);
    expect(answer.text, path).not.toMatch(REACHED);
    seen[answer.status === 403 && answer.text.includes('手机上') ? 'refused' : 'passed']++;
    if (REACHED.test(await direct(path))) seen.reached++;
  }, { runs: 500 });
  // 生成的写法里确实有能打到真删接口的，也有手机放行了的。
  expect(seen.reached).toBeGreaterThan(15); expect(seen.refused).toBeGreaterThan(200); expect(seen.passed).toBeGreaterThan(20);
});
