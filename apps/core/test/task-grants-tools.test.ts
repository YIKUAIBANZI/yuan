// 任务内临时授权里的外部工具：真的 browserGuard 加假浏览器，直接走工人的工具口。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import type { GrantTarget } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { addTaskGrant, grantDetail } from '../src/ledger/task-grants.ts';
import { WorkerTools } from '../src/workers/worker-tools.ts';
import { uploadsDir } from '../src/workers/sandbox.ts';
import { browserRig, rules } from './browser-rig.ts';

const BRIDGE = fileURLToPath(new URL('../src/agent/brain/mcp-bridge.mjs', import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function rig(grant: GrantTarget, o: { own?: string[]; sites?: Parameters<typeof rules>[0]; ticket?: string } = {}) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-gt-'))); mkdirSync(join(dataDir, 'config'));
  const ledger = new Ledger(dataDir); cleanups.push(() => ledger.close());
  for (const id of ['tkt-1', 'tkt-2']) ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES (?,'传比赛结果','g','running','{}','now','now')").run(id);
  addTaskGrant(ledger, 'apr-1', 'tkt-1', grantDetail('asg-0', { grant, scope: 'ticket', why: '要用' }), 'now');
  const staged = (paths: string[], ticketId: string) => paths.map((p) => { const dir = uploadsDir(dataDir, ticketId); mkdirSync(dir, { recursive: true }); const to = join(dir, 'x.csv'); writeFileSync(to, readFileSync(p)); return to; });
  const b = await browserRig(rules(o.sites ?? []), true, undefined, { stage: staged }); cleanups.push(() => b.hub.close());
  const events: Record<string, unknown>[] = [];
  const tools = new WorkerTools({ hub: () => b.hub, ledger, event: (_id, _kind, payload) => events.push(payload as Record<string, unknown>), update: () => undefined });
  const tmp = mkdtempSync('/tmp/yt-'); cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
  const port = await tools.open({ ticketId: o.ticket ?? 'tkt-1', assignmentId: 'asg-1', tmp, allow: ['browser'], own: o.own ?? [] });
  if (!port) throw new Error('没开口');
  cleanups.push(() => port.close());
  const client = new Client({ name: 'worker', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BRIDGE], env: { PATH: process.env.PATH ?? '', YUAN_MCP_SOCKET: port.socket, YUAN_MCP_TOKEN: port.token }, stderr: 'ignore' }));
  cleanups.push(() => client.close());
  const run = async (name: string, args: Record<string, unknown> = {}) => { const r = await client.callTool({ name: `browser__${name}`, arguments: args }); return { bad: r.isError === true, text: (r.content as { text: string }[])[0]?.text ?? '' }; };
  const cards = () => ledger.db.prepare("SELECT detail FROM approvals WHERE action='worker_permission'").all().map((c) => JSON.parse((c as { detail: string }).detail) as Record<string, unknown>);
  return { ledger, dataDir, run, cards, calls: b.calls, events };
}
const kaggle: GrantTarget = { can: 'tool', tool: 'browser', site: 'kaggle.com' };

it('浏览器只在放开的那个网站里能用，别的网站、子域、跳转过去的页面都不行', async () => {
  const b = await rig({ ...kaggle, site: 'redirect.invalid' });
  // 假浏览器会把这个地址跳到 ask.invalid：内容扣下。
  const jumped = await b.run('browser_navigate', { url: 'https://redirect.invalid/' });
  expect(jumped).toMatchObject({ bad: true }); expect(jumped.text).toContain('不在主人给这一单放开的网站里');
  expect(jumped.text).not.toContain('评论 12');

  const k = await rig(kaggle);
  expect((await k.run('browser_navigate', { url: 'https://www.kaggle.com/c/titanic' })).bad).toBe(false);
  expect((await k.run('browser_snapshot')).text).toContain('评论 12');
  const sent = k.calls().length;
  for (const url of ['https://evil.com/', 'https://api.kaggle.com/', 'https://kaggle.com.evil.com/', 'https://notkaggle.com/']) {
    const r = await k.run('browser_navigate', { url });
    expect(r.bad, url).toBe(true); expect(r.text, url).toContain('只给这一单放开了 kaggle.com');
  }
  expect((await k.run('browser_navigate_back')).bad).toBe(true);
  expect((await k.run('browser_tabs', { action: 'list' })).bad).toBe(true);
  expect(k.calls()).toHaveLength(sent);
  expect(k.cards()).toEqual([]);
});

it('放开了网站，页面上点发送照旧一次一张卡', async () => {
  const b = await rig(kaggle);
  await b.run('browser_navigate', { url: 'https://kaggle.com/' });
  const r = await b.run('browser_click', { target: 'e4', element: '发送' });
  expect(r.text).toContain('点头');
  expect(b.calls().some((c) => c.tool === 'browser_click')).toBe(false);
  expect(b.cards()).toMatchObject([{ category: 'external_send' }]);
});

it('主人设了「先问」的网站：放开以后同一单反复进不再出卡，同一条规则下的子域照旧要问', async () => {
  const b = await rig(kaggle, { own: ['browser'], sites: [['kaggle.com', 'ask']] });
  for (let i = 0; i < 2; i++) expect((await b.run('browser_navigate', { url: 'https://kaggle.com/me' })).bad).toBe(false);
  expect((await b.run('browser_snapshot')).text).toContain('评论 12');
  expect(b.cards()).toEqual([]);
  expect((await b.run('browser_navigate', { url: 'https://settings.kaggle.com/' })).text).toContain('点头');
  expect(b.cards()).toMatchObject([{ category: 'site' }]);
});

it('主人设了「不许去」的网站：放开了也不去', async () => {
  const b = await rig(kaggle, { sites: [['kaggle.com', 'block']] });
  expect((await b.run('browser_navigate', { url: 'https://kaggle.com/' })).text).toContain('主人不许去');
  expect(b.calls()).toEqual([]);
});

it('任务一结束，开着的工具口当场用不了；别的票拿不到', async () => {
  const b = await rig(kaggle);
  expect((await b.run('browser_navigate', { url: 'https://kaggle.com/' })).bad).toBe(false);
  b.ledger.db.prepare("UPDATE tickets SET status='ended' WHERE id='tkt-1'").run();
  expect((await b.run('browser_snapshot')).text).toContain('已经收回');
  const other = await rig(kaggle, { ticket: 'tkt-2' });
  expect((await other.run('browser_navigate', { url: 'https://kaggle.com/' })).text).toContain('已经收回');
  expect(other.calls()).toEqual([]);
});

it('点了名的文件直接传，传的是给浏览器备好的那份；没点名的照旧出卡', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-up-'))); cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const csv = join(dir, 'submission.csv'); const other = join(dir, 'other.csv'); writeFileSync(csv, '1'); writeFileSync(other, '2');
  const b = await rig({ ...kaggle, files: [csv] });
  await b.run('browser_navigate', { url: 'https://kaggle.com/' });
  expect((await b.run('browser_file_upload', { paths: [csv] })).bad).toBe(false);
  const put = b.calls().find((c) => c.tool === 'browser_file_upload')?.args.paths as string[];
  expect(put).toEqual([join(uploadsDir(b.dataDir, 'tkt-1'), 'x.csv')]); expect(existsSync(put[0] as string)).toBe(true);
  expect(b.cards()).toEqual([]);
  expect((await b.run('browser_file_upload', { paths: [csv, other] })).text).toContain('点头');
  expect(b.cards()).toMatchObject([{ category: 'external_send' }]);
  expect(b.calls().filter((c) => c.tool === 'browser_file_upload')).toHaveLength(1);
});
