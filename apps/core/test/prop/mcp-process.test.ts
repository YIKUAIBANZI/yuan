import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dump } from 'js-yaml';
import { afterEach, expect, it, vi } from 'vitest';
import { startMcp, type McpHub } from '../../src/agent/mcp.ts';
import { gateOf } from '../../src/agent/mcp-gate.ts';
import { forAll } from './kit.ts';

const FAKE = fileURLToPath(new URL('./fake-stdio-mcp.mjs', import.meta.url));
const hubs: McpHub[] = [];
afterEach(async () => { for (const h of hubs.splice(0)) await h.close(); });
type Tool = { name: string; readOnly?: boolean };

async function rig(tools: Tool[], extra: object = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-mcp-proc-'));
  mkdirSync(join(dataDir, 'config'));
  writeFileSync(join(dataDir, 'tools.json'), JSON.stringify(tools));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { x: { command: process.execPath, args: [FAKE, dataDir], ...extra } } }));
  const hub = await startMcp({ dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, callbackUrl: () => 'http://localhost/cb', log: () => undefined, approve: async () => ({ allow: false, reason: '' }), catalog: [] });
  hubs.push(hub);
  const delivered = () => readFileSync(join(dataDir, 'delivered.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { tool: string; id: string });
  const pid = () => Number(readFileSync(join(dataDir, 'pid'), 'utf8'));
  return { hub, delivered, pid };
}

it('服务进程在调用前、中、后任意时刻退出：之后的调用照常成功，写类调用最多投递一次', async () => {
  const r = await rig([{ name: 'read', readOnly: true }, { name: 'write' }]);
  const seen = { before: 0, during: 0, after: 0, together: 0, cutWrite: 0 };
  let n = 0;
  // 上一步让它退出、还没等它退完的那个进程。
  let dying: number | undefined;
  const gone = (pid: number) => vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { interval: 5 });
  await forAll((d) => d.list((x) => ({ kill: x.pick(['no', 'before', 'during', 'after'] as const), noticed: x.bool(),
    calls: x.list((y) => y.pick(['read', 'write'] as const), 1, 3) }), 1, 3), async (steps) => {
    const ids: { id: string; tool: string }[] = [];
    for (const { kill, noticed, calls } of steps) {
      // 同一个调用连着遇上两次退出不在这条规矩里：这一步还要让它退出的话，先等上一个退完、连回来。
      if (dying !== undefined && (noticed || kill !== 'no')) { await gone(dying); if (kill !== 'no') await r.hub.call('x', 'read', { id: `c${++n}` }); }
      dying = undefined;
      if (kill === 'before') {
        const pid = r.pid();
        process.kill(pid, 'SIGKILL');
        if (noticed) await gone(pid); else dying = pid;
        seen.before++;
      } else if (kill !== 'no') seen[kill]++;
      if (calls.length > 1) seen.together++;
      const batch = calls.map((tool, i) => ({ tool, id: `c${++n}`, die: i === 0 && (kill === 'during' || kill === 'after') ? kill : 'no' }));
      ids.push(...batch);
      if (kill === 'after') dying = r.pid();
      const out = await Promise.all(batch.map(({ tool, id, die }) => r.hub.call('x', tool, { id, die })));
      for (const [i, o] of out.entries()) {
        // 读的重发一次没坏处：同时发出的读调用一个都不该失败。
        if (batch[i]?.tool === 'read') expect(o.text, `${kill} 读`).toBe('ok');
        else if (o.isError) { seen.cutWrite++; expect(o.text).toContain('可能已经做了'); }
      }
    }
    for (const tool of ['read', 'write']) {
      const id = `c${++n}`;
      expect((await r.hub.call('x', tool, { id })).text, `收尾的 ${tool}`).toBe('ok');
      ids.push({ id, tool });
    }
    const log = r.delivered();
    for (const { id, tool } of ids) if (tool === 'write') expect(log.filter((l) => l.id === id).length, `${id} 投递次数`).toBeLessThanOrEqual(1);
  }, { runs: 30 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(3);
}, 30_000);

it('服务任意增删工具并发出通知之后，目录等于它现在的清单，审批类别照规则重算，主人的设置还算数', async () => {
  const NAMES = ['read_note', 'send_mail', 'pay_bill', 'save_note', 'list_posts', 'tidy'];
  const ASK = ['tidy'], BLOCK = ['save_note'];
  const r = await rig([{ name: 'change' }], { ask: ASK, block: BLOCK });
  const seen = { gated: 0, forced: 0, blocked: 0, removed: 0, burst: 0 };
  let last: string[] = [];
  await forAll((d) => d.list((x) => ({ notices: x.int(1, 3), tools: NAMES.filter(() => x.bool()).map((name) => ({ name, readOnly: x.bool() })) }), 1, 4), async (changes) => {
    let want: Tool[] = [];
    // 连着改，不等上一次的通知处理完。
    for (const c of changes) {
      want = [{ name: 'change' }, ...c.tools];
      if (c.notices > 1) seen.burst++;
      await r.hub.call('x', 'change', { tools: want, notices: c.notices });
    }
    const expected = want.filter((t) => !BLOCK.includes(t.name)).map((t) => [t.name, gateOf({ name: t.name, readOnly: t.readOnly === true, forced: ASK.includes(t.name) })]);
    await vi.waitFor(() => expect(r.hub.catalog().map((t) => [t.name, t.gate])).toEqual(expected), { timeout: 2000, interval: 5 });
    if (expected.some(([, g]) => g)) seen.gated++;
    if (expected.some(([n]) => n === 'tidy')) seen.forced++;
    if (want.some((t) => BLOCK.includes(t.name))) seen.blocked++;
    if (last.some((n) => !want.some((t) => t.name === n))) seen.removed++;
    last = want.map((t) => t.name);
  }, { runs: 80 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(10);
});
