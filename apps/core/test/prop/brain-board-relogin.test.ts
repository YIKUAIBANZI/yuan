import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { BrainPermits } from '../../src/agent/brain/permits.ts';
import { agentRegistry } from '../../src/agent/brain/registry.ts';
import type { Availability, BrainLogin } from '../../src/agent/brain/types.ts';
import { mountBrain } from '../../src/http/brain.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';
import { fakeKeychain, testLive } from '../helpers.ts';
import { forAll } from './kit.ts';

class CountingBrain extends ScriptedBrain {
  probes = 0;
  override async detect(): Promise<Availability> { this.probes++; return { ok: true }; }
  async login(): Promise<BrainLogin> { return { done: Promise.resolve(true) }; }
}

type Op = 'say' | 'detect' | 'link' | 'login' | 'view' | 'wait';
const OPS: Op[] = ['say', 'say', 'say', 'detect', 'link', 'login', 'view', 'wait'];

it('看板重新检测、换连接方式或登录之后，下一轮必定重新问一次登录，没动过看板就不问', async () => {
  let after = 0; let quiet = 0;
  await forAll((d) => ({ mode: d.pick(['auto', 'native', 'acp']), ops: d.list((e) => e.pick(OPS), 2, 7) }), async ({ mode, ops }) => {
    let at = Date.parse('2026-12-01T10:00:00+08:00');
    const claude = new CountingBrain('claude', () => '答');
    const f = yuanFixture({ brains: { claude }, now: () => new Date(at) });
    f.yuan.chain.setChain(['claude', 'codex', 'deepseek']);
    f.yuan.chain.setPick('claude', { model: 'opus', effort: 'high' });
    const app = new Hono();
    mountBrain(app, { chain: f.yuan.chain, models: f.yuan.models, permits: new BrainPermits(f.ledger, { onChange: () => {} }), ledger: f.ledger, live: testLive(f.config),
      security: { env: {}, runSecurity: fakeKeychain().runSecurity }, registry: agentRegistry(async () => ({ agents: [] })), changed: () => {} });
    const json = (method: string, body?: object) => ({ method, headers: { 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) });
    // asked：这一轮之前该不该重问。第一轮之前从没问过。
    let asked = true; let said = 0;
    for (const op of [...ops, 'say' as const]) {
      const before = claude.probes;
      if (op === 'say') {
        f.say(`第${++said}句`); await f.yuan.settled();
        expect(claude.probes - before, `第${said}句，之前：${ops.join()}`).toBe(asked ? 1 : 0);
        if (said > 1) { if (asked) after++; else quiet++; }
        asked = false;
      } else if (op === 'wait') at += 60_000;
      else {
        const r = op === 'detect' ? await app.request('/api/brain/detect', json('POST'))
          : op === 'link' ? await app.request('/api/brain/claude/link', json('PUT', { mode }))
          : op === 'login' ? await app.request('/api/brain/claude/login', json('POST', {}))
          : await app.request('/api/brain');
        expect(r.status).toBe(200);
        // 看一眼页面只有第一次才真去问，问过了就同样作废缓存。
        if (op !== 'view' || claude.probes > before) asked = true;
      }
    }
    await f.yuan.close();
  }, { runs: 20 });
  expect(after).toBeGreaterThan(8);
  expect(quiet).toBeGreaterThan(8);
});
