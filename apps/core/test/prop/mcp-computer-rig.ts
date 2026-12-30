// 真的电脑操控服务加假助手；界面、窗口、选择框都靠改文件和环境变量来变。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computerBuiltin } from '../../src/agent/mcp-computer.ts';
import { startMcp, type McpHub } from '../../src/agent/mcp.ts';

const FAKE = fileURLToPath(new URL('../fakes/fake-computer-helper.mjs', import.meta.url));
export const APP = 'com.tencent.xinWeChat';
export type Node = { d: number; ref: string; role: string; name: string; value: string; act: boolean; target?: string; confirm?: string };

export async function computerRig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-cpp-'));
  mkdirSync(join(dataDir, 'config'));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), 'servers: {}\n');
  const tree = join(dataDir, 'tree.json'), panel = join(dataDir, 'panel'), log = join(dataDir, 'verbs.jsonl');
  const setTree = (top: Partial<Node> = {}) => writeFileSync(tree, JSON.stringify([{ d: 0, ref: 'w0', role: 'window', name: '聊天', value: '', act: false, ...top },
    { d: 1, ref: 'w0.0', role: 'textbox', name: '消息', value: '', act: true }, { d: 1, ref: 'w0.1', role: 'button', name: '下一页', value: '', act: true }]));
  const setPanel = (open: boolean) => writeFileSync(panel, open ? 'open' : '');
  setTree(); setPanel(false); writeFileSync(log, '');
  const helper = ['/usr/bin/env', `FAKE_LOG=${log}`, `FAKE_PANEL=${panel}`, `FAKE_TREE=${tree}`, process.execPath, FAKE];
  const hub: McpHub = await startMcp({ callbackUrl: () => 'http://localhost/cb', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined,
    approve: async () => ({ allow: true, reason: '' }), builtins: [computerBuiltin(dataDir, { list: () => [], allow: () => {} }, undefined, helper)] });
  await hub.connect('computer');
  /** 真正会动到界面的那几个动词，按发生先后。 */
  const inputs = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as string[])[0] as string).filter((v) => ['click', 'key', 'type', 'scroll', 'press', 'set'].includes(v));
  const call = async (tool: string, args: object) => {
    const a = { app: APP, ...args };
    const gate = hub.gate('computer', tool, a);
    if (gate?.block) return { text: gate.block, isError: true, gate };
    return { ...await hub.call('computer', tool, a), gate };
  };
  const shot = async () => (JSON.parse((await call('screenshot', {})).text.split('\n')[0] as string) as { shot: string }).shot;
  const refs = async () => { const { text } = await call('ui_tree', {}); return [...text.matchAll(/\[ref=([^\]]+)\]/g)].map((m) => m[1] as string); };
  return { hub, setTree, setPanel, inputs, call, shot, refs };
}
