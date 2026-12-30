import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { AcpBrain } from '../../src/agent/brain/acp.ts';
import { consolidateChoice } from '../../src/agent/brain/api-models.ts';
import { BrainChain } from '../../src/agent/brain/chain.ts';
import { claudeLabel } from '../../src/agent/brain/claude-models.ts';
import type { BrainProvider } from '../../src/agent/brain/types.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { setSetting } from '../../src/settings/store.ts';
import { testConfig } from '../helpers.ts';
import { forAll, type Draw } from './kit.ts';

const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-choices-'));
const ledger = new Ledger(dir);
afterAll(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

const IDS = ['claude', 'codex', 'kimi', 'antigravity'];
const family = (d: Draw) => ({ connected: d.int(0, 3) > 0, once: d.int(0, 3) > 0, off: d.int(0, 4) === 0,
  // undefined：没登录或列不出来。
  models: d.int(0, 4) === 0 ? undefined : d.list(() => ({ hidden: d.int(0, 3) === 0, closed: d.int(0, 3) === 0 }), 0, 3) });

it('连着、能一次问答、没停用、有开着的型号的订阅 CLI，整理记忆里一个不少地能选', async () => {
  const config = testConfig(dir, 'http://127.0.0.1:9');
  let offered = 0; let left = 0;
  await forAll((d) => ({ families: IDS.map(() => family(d)), order: d.int(0, 23), chosen: d.pick([undefined, ...IDS, 'deepseek']) }), async ({ families, order, chosen }) => {
    ledger.db.exec("DELETE FROM brain_order; DELETE FROM settings");
    const ids = [...IDS]; const shuffled: string[] = [];
    for (let rest = order; ids.length; rest = Math.floor(rest / (ids.length + 1))) shuffled.push(...ids.splice(rest % ids.length, 1));
    const brains = Object.fromEntries(IDS.flatMap((id, i) => families[i]?.connected ? [[id, { id, close: async () => {}, ...(families[i].once && { once: async () => null }) } as unknown as BrainProvider]] : []));
    shuffled.filter((id) => brains[id]).forEach((id, i) => ledger.db.prepare('INSERT INTO brain_order(brain, position) VALUES (?, ?)').run(id, i));
    const chain = new BrainChain(ledger.db, brains);
    const lists = new Map(IDS.map((id, i) => [id, families[i]?.models?.map((m, k) => ({ id: `${id}-${k}`, label: 'm', efforts: [], ...(m.hidden && { hidden: true as const }) }))]));
    for (const [i, id] of IDS.entries()) {
      const f = families[i] as ReturnType<typeof family>;
      chain.setModelPrefs(id, { order: [], off: (f.models ?? []).flatMap((m, k) => m.closed ? [`${id}-${k}`] : []), starred: [] });
      if (f.off) chain.setOff(id, true);
    }
    if (chosen) setSetting(ledger, 'models.consolidate', chosen);
    const want = IDS.filter((_, i) => { const f = families[i] as ReturnType<typeof family>; return f.connected && f.once && !f.off && f.models?.some((m) => !m.hidden && !m.closed); });
    const got = await consolidateChoice({ config, models: { list: () => [] } as never, chain, ledger, listed: async (id) => lists.get(id) });
    expect(got.options.map((o) => o.id).filter((id) => id !== 'deepseek').sort()).toEqual([...want].sort());
    if (got.value !== null) expect(got.options.map((o) => o.id)).toContain(got.value);
    if (chosen && want.includes(chosen)) { expect(got.value).toBe(chosen); expect(got.cli?.id).toBe(chosen); }
    offered += want.length; left += IDS.length - want.length;
    await chain.close();
  }, { runs: 200 });
  expect(offered).toBeGreaterThan(100);
  expect(left).toBeGreaterThan(100);
});

it('型号的标签就是 CLI 报的名字，默认那一项写出说明开头的型号', async () => {
  const words = ['Opus', 'Sonnet', 'Haiku', 'Fable', '(1M)', ' ', '·', '5.6', '中', 'Default (recommended)'];
  let named = 0;
  await forAll((d) => {
    const model = d.bool() ? `${d.pick(['Opus', 'Sonnet', 'Fable', 'Mythos'])} ${d.int(1, 12)}${d.pick(['', '.1', '.5', '.6'])}` : undefined;
    return { id: d.pick(['default', 'opus', 'sonnet', 'haiku', 'opusplan', 'best', 'claude-opus-9-1', 'sonnet[1m]']), name: d.text(words, 4),
      model, description: model === undefined ? d.pick([undefined, null, '', '最新的那个 · For work']) : `${model} · ${d.text(words, 4)}` };
  }, ({ id, name, model, description }) => {
    const label = claudeLabel(id, name, description);
    if (id !== 'default') { expect(label).toBe(name); return; }
    if (model === undefined) expect(label).toBe('默认');
    else { expect(label).toBe(`默认（${model}）`); named++; }
  });
  expect(named).toBeGreaterThan(10);
});

// 只会握手和回 /usage 的 ACP agent；回什么、怎么收场读同目录的文件。
const AGENT = `
import { readFileSync } from 'node:fs';
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
let rest = '';
process.stdin.setEncoding('utf8').on('data', (c) => { const lines = (rest + c).split('\\n'); rest = lines.pop(); for (const l of lines) {
  const m = JSON.parse(l);
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === 'session/new') {
    send({ id: m.id, result: { sessionId: 's' } });
    setTimeout(() => send({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'usage', description: 'u' }] } } }), 5);
  } else if (m.method === 'session/prompt') {
    const { text, stop } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
    send({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    send({ id: m.id, result: { stopReason: stop } });
  } else if (m.id !== undefined) send({ id: m.id, result: {} });
} });`;

it('/usage 一条额度也没读出时，原文要留在日志里', async () => {
  const data = mkdtempSync(join(tmpdir(), 'yuan-prop-usage-'));
  const script = join(data, 'agent.mjs'); writeFileSync(script, AGENT);
  const reply = join(data, 'reply.json');
  const brain = new AcpBrain({ dataDir: data, db: ledger.db, env: { PATH: process.env.PATH, HOME: data },
    kind: { id: 'antigravity', command: process.execPath, args: [script, reply], login: 'x' } });
  const logged = () => { try { return readdirSync(join(data, 'logs')).map((f) => readFileSync(join(data, 'logs', f), 'utf8')).join(''); } catch { return ''; } };
  const WORDS = ['Quota', '额度', ' ', '\n', '**', '- ', 'remaining', 'used', '%', 'week', ':', 'resets soon', '满了'];
  let odd = 0;
  // 百分号前面不放数字：认得出的额度行一定有数字百分比。
  await forAll((d) => ({ text: `第${odd++}次 ${d.text(WORDS, 10)}`, stop: d.pick(['end_turn', 'end_turn', 'refusal', 'max_tokens']) }), async ({ text, stop }) => {
    const clean = text.replace(/第(\d+)次/, (_, n: string) => `#${'x'.repeat(Number(n) % 40 + 1)}`);
    writeFileSync(reply, JSON.stringify({ text: clean, stop }));
    const before = logged().length;
    expect(await brain.readQuota()).toEqual([]);
    const line = logged().slice(before).split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { message?: string }).message ?? '').join('\n');
    if (stop === 'end_turn') expect(line).toContain(clean);
    else expect(line).toContain(stop);
  }, { runs: 14 });
  await brain.close();
  rmSync(data, { recursive: true, force: true });
});
