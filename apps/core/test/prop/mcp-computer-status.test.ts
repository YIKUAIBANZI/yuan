import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { startMcp, type McpHub } from '../../src/agent/mcp.ts';
import { env, run } from './mcp-rig.ts';
import { forAll } from './kit.ts';

const FAKE = fileURLToPath(new URL('./fake-stdio-mcp.mjs', import.meta.url));
const hubs: McpHub[] = [];
afterEach(async () => { for (const h of hubs.splice(0)) await h.close(); });

it('只有出错回执里结构化的 status 是 partial 或 unknown 时，才告诉模型动作可能已经生效', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-mcp-status-'));
  mkdirSync(join(dataDir, 'config'));
  let reply = { text: '', isError: false };
  const hub = await startMcp({ dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, callbackUrl: () => 'http://localhost/cb', log: () => undefined, approve: async () => ({ allow: false, reason: '' }), catalog: [],
    builtins: [{ name: 'computer', label: '电脑', command: process.execPath, args: [FAKE], guard: () => null,
      wrap: (raw) => ({ close: () => raw.close(), listTools: async () => ({ tools: [{ name: 'ui_tree', inputSchema: { type: 'object' as const } }] }),
        callTool: async () => ({ content: [{ type: 'text', text: reply.text }], isError: reply.isError }) }) }] });
  hubs.push(hub);
  const noise = ['partial', 'unknown', '"status"', ':', '{', '}', ' ', '状态', 'status: unknown', '"status":"partial"', '\n'];
  const seen = { uncertain: 0, lookalike: 0, ok: 0 };
  await forAll((d) => {
    const isError = d.bool();
    const status = d.pick(['partial', 'unknown', 'blocked', 'done', 'needs_owner', undefined]);
    const said = d.text(noise, 6);
    const shape = d.pick(['json', 'plain', 'nested'] as const);
    const text = shape === 'plain' ? said : JSON.stringify(shape === 'json' ? { ...(status && { status }), reason: said } : { detail: { status: 'partial' }, reason: said, ...(status && { status }) });
    // 独立的判法：自己按生成时的结构说，不再解析。
    const want = isError && shape !== 'plain' && (status === 'partial' || status === 'unknown');
    return { isError, text, want };
  }, async ({ isError, text, want }) => {
    reply = { text, isError };
    const out = await run(hub, 'mcp__computer__ui_tree', {}, env());
    if (want) seen.uncertain++; else if (/partial|unknown/.test(text)) seen.lookalike++;
    if (!isError) seen.ok++;
    expect(out.includes('禁止整步重放')).toBe(want);
  }, { runs: 500 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(50);
});
