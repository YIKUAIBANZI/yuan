import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import { computerBuiltin } from '../../src/agent/mcp-computer.ts';
import { startMcp } from '../../src/agent/mcp.ts';
import { forAll, type Draw } from './kit.ts';
import { platform } from '../../src/platform/index.ts';

const FAKE = fileURLToPath(new URL('../fakes/fake-computer-helper.mjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-tree-'));
const close: (() => unknown)[] = [];
afterAll(async () => { for (const c of close) await c(); rmSync(dir, { recursive: true, force: true }); });

type Node = { d: number; ref: string; role: string; name: string; value: string; act: boolean };
const node = (d: Draw) => ({ d: d.int(0, 2), role: d.pick(['window', 'group', 'button', 'textbox', 'text']), name: d.pick(['', '发送', '聊天']), value: d.pick(['', 'x']), act: d.int(0, 5) === 0 });

it.skipIf(!platform.info.can.computer)('读界面：一个节点也没有才让先打开应用，有节点却没有能操作的才让改看截图', async () => {
  mkdirSync(join(dir, 'config')); writeFileSync(join(dir, 'config/mcp.yaml'), 'servers: {}\n');
  const tree = join(dir, 'tree.json'); writeFileSync(tree, '[]');
  const helper = ['/usr/bin/env', `FAKE_TREE=${tree}`, process.execPath, FAKE];
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/cb', dataDir: dir, env: { PATH: process.env.PATH, HOME: dir }, log: () => undefined,
    approve: async () => ({ allow: true, reason: '' }), builtins: [computerBuiltin(dir, { list: () => [], allow: () => {} }, undefined, helper)] });
  close.push(() => hub.close());
  await hub.connect('computer');
  const seen = { empty: 0, inert: 0, live: 0 };
  await forAll((d) => d.list(node, 0, 5), async (nodes) => {
    writeFileSync(tree, JSON.stringify(nodes.map((n, i): Node => ({ ...n, ref: `w0.${i}` }))));
    const { text } = await hub.call('computer', 'ui_tree', { app: 'com.apple.calculator' });
    const kind = nodes.length === 0 ? 'empty' : nodes.some((n) => n.act) ? 'live' : 'inert';
    seen[kind]++;
    expect([text.includes('open_app'), text.includes('screenshot'), text.includes('[ref=')], text).toEqual([kind === 'empty', kind === 'inert', kind === 'live']);
  }, { runs: 60 });
  expect(Math.min(seen.empty, seen.inert, seen.live)).toBeGreaterThan(5);
});
