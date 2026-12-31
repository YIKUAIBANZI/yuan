// computer.test.ts 和 computer-hands.test.ts 共用的搭法：真的 hub 和自带服务，助手换成 fakes/fake-computer-helper.mjs。
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dump } from 'js-yaml';
import { afterEach, beforeEach } from 'vitest';
import type { BrowserSites, ComputerApp } from '@yuan/shared';
import { computerBuiltin } from '../src/agent/mcp-computer.ts';
import { helperOf } from '../src/computer/helper.ts';
import { browserGuard } from '../src/agent/mcp-browser.ts';
import type { PermissionAsk } from '../src/agent/brain/types.ts';
import { startMcp, type Builtin, type McpHub } from '../src/agent/mcp.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { Ledger } from '../src/ledger/db.ts';
import { appList } from '../src/settings/computer.ts';
import { change, type SettingsDeps } from '../src/settings/http.ts';
import type { Live } from '../src/settings/store.ts';
import { testConfig } from './helpers.ts';

export const FAKE = fileURLToPath(new URL('./fakes/fake-computer-helper.mjs', import.meta.url));
export const BROWSER = fileURLToPath(new URL('./fakes/fake-browser-mcp.ts', import.meta.url));
export const BRIDGE = fileURLToPath(new URL('../src/agent/brain/mcp-bridge.mjs', import.meta.url));
export const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
// probe 和 status 由测试进程自己跑假助手，靠环境变量控制。
beforeEach(() => { delete process.env.FAKE_PROBE; delete process.env.FAKE_SCREEN; delete process.env.FAKE_AX; });

export const live = { config: testConfig('/tmp', 'http://127.0.0.1:9'), workers: { workers: {} }, watchdog: { budget: { tokens: null } } } as unknown as Live;
export const CALC: ComputerApp = { bundle: 'com.apple.calculator', name: '计算器' };
export const NOTES = 'com.apple.Notes';
export const MEMO: ComputerApp = { bundle: NOTES, name: '备忘录' };

export type Node = { d: number; ref: string; role: string; name: string; value: string; act: boolean; at?: number[] };
export async function rig(opts: { ask?: ComputerApp[]; yaml?: boolean; on?: boolean; tree?: Node[]; allow?: boolean | 'always'; sites?: BrowserSites['rules']; env?: Record<string, string> } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-cp-'));
  mkdirSync(join(dataDir, 'config'));
  if (opts.yaml) writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: {} }));
  // 设置接口只认数据目录里编好的那个助手，把假的放在那里。
  mkdirSync(join(dataDir, 'run'));
  const [bin] = helperOf(dataDir) as [string];
  copyFileSync(FAKE, bin); chmodSync(bin, 0o755);
  // 先问我的名单和真入口一样，每次现从设置表读。
  const ledger = new Ledger(dataDir); cleanups.push(() => ledger.close());
  if (opts.ask) change({ ledger, live, emit: () => undefined } as unknown as SettingsDeps, 'computer.ask', opts.ask);
  // hub 只给自带服务透传 PATH、HOME、LANG，FAKE_TREE 靠 env 命令塞进助手；改写这个文件就是界面变了。
  const treeFile = join(dataDir, 'tree.json');
  const setTree = (nodes: Node[]) => writeFileSync(treeFile, JSON.stringify(nodes));
  if (opts.tree) setTree(opts.tree);
  const verbLog = join(dataDir, 'verbs.jsonl'); writeFileSync(verbLog, '');
  // 当前网址同样靠文件改：主人自己换了页就改写它。
  const pageFile = join(dataDir, 'page'); writeFileSync(pageFile, '');
  const setPage = (url: string) => writeFileSync(pageFile, url);
  // 系统的文件选择框开没开，也靠文件改。
  const panelFile = join(dataDir, 'panel'); writeFileSync(panelFile, '');
  const setPanel = (state: '' | 'open' | 'after-press') => writeFileSync(panelFile, state);
  // 假助手其余的开关（见它的文件头），同样一个开关一个文件，空着就是默认。
  const switchFile = (name: string) => join(dataDir, `fake-${name}`);
  const switches = ['WORDS', 'CHANGED', 'PATCH', 'DRAG', 'SLOW'] as const;
  for (const name of switches) writeFileSync(switchFile(name), '');
  const fake = (name: typeof switches[number], content: string) => writeFileSync(switchFile(name), content);
  const env = [...switches.map((name) => `FAKE_${name}=${switchFile(name)}`), ...Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`)];
  const helper = ['/usr/bin/env', ...env, `FAKE_LOG=${verbLog}`, `FAKE_PAGE=${pageFile}`, `FAKE_PANEL=${panelFile}`, ...(opts.tree ? [`FAKE_TREE=${treeFile}`] : []), process.execPath, FAKE];
  // 助手实际做过的动作；name、probe 是闸门现问的，不算。
  const verbs = () => readFileSync(verbLog, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as string[])[0] as string).filter((v) => !['name', 'probe', 'cursor', 'cursor-to'].includes(v));
  const calls = (verb: string) => readFileSync(verbLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]).filter((l) => l[0] === verb).map((l) => l.slice(1));
  const browser: Builtin = { name: 'browser', label: '浏览器', command: process.execPath, args: [BROWSER], page: true, guard: browserGuard(() => ({ default: 'allow', rules: [] })) };
  const asks: PermissionAsk[] = [];
  const hub: McpHub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined,
    approve: async (ask) => { asks.push(ask); return opts.allow ? { allow: true, reason: '', ...(opts.allow === 'always' && { always: true as const }) } : { allow: false, reason: '主人拒绝了。' }; }, builtins: [browser, computerBuiltin(dataDir, appList(ledger), () => ({ default: 'allow', rules: opts.sites ?? [] }), helper)] });
  cleanups.push(() => hub.close());
  if (opts.on !== false) await hub.connect('computer');
  return { hub, dataDir, ledger, setTree, setPage, setPanel, fake, asks, verbs, calls };
}
export const gate = (hub: McpHub, tool: string, args: object) => hub.gate('computer', tool, args);

// 界面元素：假助手的树由测试给，改写它就是界面变了。
export const win = (name = '聊天'): Node => ({ d: 0, ref: 'w0', role: 'window', name, value: '', act: false });
export const el = (i: number, role: string, name: string): Node => ({ d: 1, ref: `w0.${i}`, role, name, value: '', act: true });
export const chat = (send = '发送'): Node[] => [win(), el(0, 'textbox', '消息'), el(1, 'button', send), el(2, 'link', '帮助')];
export const refOf = (text: string, needle: string) => text.split('\n').find((l) => l.includes(needle))?.match(/\[ref=([^\]]+)\]/)?.[1] as string;
export const snapOf = (text: string) => text.match(/\[ref=([a-z0-9]+)\./)?.[1];
export const wechat = 'com.tencent.xinWeChat';

// 前台那几样要先过闸门（绑定目标），和元、工人走的一样。
export const act = (hub: McpHub, tool: string, args: object) => {
  const bound = { ...args };
  hub.gate('computer', tool, bound);
  return hub.call('computer', tool, bound);
};
export const shotId = (text: string) => (JSON.parse(text.split('\n')[0] as string) as { shot: string }).shot;

export const turn = (ownerAsked?: (s: string) => boolean) => ({ config: { agent: { name: '元' } }, turn: { who: { of: 'main', name: '主对话' }, turnId: 'turn-1', threadId: 'th', via: 'web', signal: new AbortController().signal }, ...(ownerAsked && { ownerAsked }) }) as unknown as ToolEnv;
export const agentCall = async (hub: McpHub, name: string, args: object, env = turn()) => {
  const tool = hub.tools(env).find((t) => t.name === `mcp__computer__${name}`);
  if (!tool) throw new Error(`没有工具 ${name}`);
  const r = await tool.execute('1' as never, args as never, undefined as never) as { content: { text: string }[] };
  return r.content[0]?.text ?? '';
};
