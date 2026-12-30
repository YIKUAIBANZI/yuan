// 真账本、真 runner、真的浏览器闸门（假 Playwright 服务）；工人那头直接往工具口的 socket 发调用。
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { stageUploads } from '../../src/agent/mcp-browser.ts';
import { decideApproval } from '../../src/ledger/approval-decide.ts';
import { clearApprovalExecutors, registerApprovalExecutor } from '../../src/ledger/approval-executors.ts';
import { uploadsDir } from '../../src/workers/sandbox.ts';
import { EXTERNAL_TOOL_ACTION, externalToolExecutor, type ToolGrant } from '../../src/workers/worker-tools.ts';
import { browserRig, rules } from '../browser-rig.ts';
import { present, shortTmp } from '../helpers.ts';
import { fixture } from '../m3-fixture.ts';
import { forAll } from './kit.ts';

let stopIn = 0; let stopNow: () => void = () => {};
const made: string[] = [];
const f = fixture('normal', undefined, { externalTools: () => browser.hub });
const browser = await browserRig(rules([]), true, () => { if (stopIn > 0 && --stopIn === 0) stopNow(); return rules([]); }, { stage: (paths, id) => stageUploads(f.d, paths, id) });
registerApprovalExecutor(EXTERNAL_TOOL_ACTION, externalToolExecutor(() => browser.hub));
afterAll(async () => { clearApprovalExecutors(); await browser.hub.close(); for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
writeFileSync(join(browser.dataDir, 'allowed-root'), dirname(uploadsDir(f.d, 'x')));
const tools = (f.runner as unknown as { run: { tools: { open(input: object): Promise<ToolGrant | null> } } }).run.tools;

function call(grant: ToolGrant, name: string, args: object): Promise<string> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: `browser__${name}`, arguments: args } });
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: grant.socket, path: '/worker', method: 'POST', headers: { authorization: `Bearer ${grant.token}`, 'content-length': Buffer.byteLength(body) } }, (res) => {
      const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => resolve(Buffer.concat(chunks).toString()));
    });
    req.on('error', reject); req.end(body);
  });
}
const PLACES = ['workspace', 'cwd', 'link', 'nested'] as const;
const EVENTS = ['approve', 'approve', 'execute', 'execute', 'recall', 'recall', 'look', 'move', 'edit', 'stop', 'stopDelivering'] as const;
type Card = { id: string; status: string; exec_result: string | null; detail: string };
let n = 0;

it('批过的外部动作至多做一次，要么做成要么原单被告知没做，传出去的是出卡那一刻的内容，停了以后什么都不再发出去', async () => {
  const seen = { delivered: 0, notSent: 0, redone: 0, stoppedQuiet: 0, stoppedMidway: 0, edited: 0 };
  const places = new Set<string>();
  await forAll((g) => ({ kind: g.pick(['upload', 'upload', 'click'] as const), place: g.pick(PLACES), size: g.pick([0, 1, 4096, 100_000]), events: g.list(() => ({ e: g.pick(EVENTS), at: g.int(1, 2) }), 1, 7), lead: g.pick(['none', 'stale', 'stale', 'midway'] as const) }), async ({ kind, place, size, events, lead }) => {
    const t = f.tickets.dispatch(`x${n++}`, { title: 'x', goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
    const a = present(f.tickets.latest(t.id));
    f.ledger.db.prepare("UPDATE effects SET status='done' WHERE status='pending'").run();
    const cwd = shortTmp(); made.push(cwd);
    const space = join(realpathSync(f.d), 'workspace', `w${n}`); mkdirSync(join(space, 'deep/er'), { recursive: true });
    f.ledger.db.prepare('UPDATE sessions SET external_id=?,cwd=? WHERE id=?').run(`ext-${t.id}`, cwd, a.session_id);
    const source = place === 'cwd' ? join(cwd, 'a.ipynb') : place === 'nested' ? join(space, 'deep/er/a.ipynb') : join(space, 'a.ipynb');
    writeFileSync(source, 'x'.repeat(size));
    const path = place === 'link' ? join(space, 'link.ipynb') : source;
    if (place === 'link') symlinkSync(source, path);
    const state = (assignment: string, ticket: string) => {
      f.ledger.db.prepare('UPDATE assignments SET status=? WHERE id=?').run(assignment, a.id);
      f.ledger.db.prepare('UPDATE tickets SET status=? WHERE id=?').run(ticket, t.id);
    };
    const action: [string, object] = kind === 'upload' ? ['browser_file_upload', { paths: [path] }] : ['browser_click', { target: 'e4', element: '发送' }];
    const sent = () => browser.calls().filter((c) => c.tool === action[0]);
    const start = sent().length;
    const cards = () => f.ledger.db.prepare("SELECT id,status,exec_result,detail FROM approvals WHERE ticket_id=? ORDER BY rowid").all(t.id) as Card[];
    // 出卡那一刻副本里的字节。
    const frozen = new Map<string, string>();
    const freeze = () => {
      for (const c of cards()) for (const file of (JSON.parse(c.detail) as { files?: { copy: string }[] }).files ?? []) if (!frozen.has(file.copy)) frozen.set(file.copy, readFileSync(source, 'utf8'));
    };
    let stopped = false; let quiet = 0;
    const acted = () => browser.calls().filter((c) => c.tool !== 'browser_snapshot').length;
    stopNow = () => { stopped = true; quiet = acted(); state('stop_requested', 'running'); };
    const round = async (list: [string, object][]) => {
      const before = f.tickets.assignment(a.id).status;
      if (!stopped) state('running', 'running');
      const grant = present(await tools.open({ ticketId: t.id, assignmentId: a.id, tmp: (made.push(shortTmp()), made.at(-1)), allow: ['browser'] }));
      try { for (const [name, args] of list) { await call(grant, name, args); freeze(); } } finally { grant.close(); }
      if (!stopped) state(before === 'running' ? 'completed' : before, 'waiting_user');
    };
    const open: [string, object] = ['browser_navigate', { url: 'https://www.kaggle.com/code' }];
    await round([open, action]);
    state('completed', 'waiting_user');
    expect(cards()).toHaveLength(1);
    expect(sent()).toHaveLength(start);
    places.add(place);

    // 「页面变了再批、再重调」和「投递前一刻停」随机拼不太出来，拿它们开头。
    const opening = { none: [], stale: ['look', 'approve', 'execute', 'recall'], midway: ['approve', 'stopDelivering'] } as const;
    for (const { e, at } of [...opening[lead].map((e) => ({ e, at: 1 })), ...events, { e: 'approve' as const, at: 1 }, { e: 'execute' as const, at: 1 }]) {
      if (e === 'approve') { const c = cards().find((x) => x.status === 'pending'); if (c) decideApproval(f.ledger, c.id, 'approve', 'owner'); }
      else if (e === 'look') await round([['browser_snapshot', {}]]);
      else if (e === 'move') await round([['browser_navigate', { url: 'https://other.example/' }]]);
      else if (e === 'edit') { writeFileSync(source, `changed ${n} ${at}`); seen.edited++; }
      else if (e === 'stop') { if (!stopped) stopNow(); }
      else if (e === 'recall') {
        const count = sent().length;
        await round([open, action]);
        if (sent().length > count) seen.redone++;
        if (stopped) seen.stoppedQuiet++;
      } else {
        if (e === 'stopDelivering' && !stopped) stopIn = at;
        const effect = f.effects().find((x) => x.kind === 'execute_approval' && x.status === 'pending' && x.payload.includes(t.id));
        if (effect) {
          const id = (JSON.parse(effect.payload) as { approvalId: string }).approvalId;
          const count = sent().length; const wasStopped = stopped;
          let deferred = false;
          try { await f.runner.execute(effect); } catch (error) { if (!(error as Error).message.includes('停')) throw error; deferred = true; }
          if (!deferred) {
            f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(effect.id);
            const delivered = sent().length > count;
            if (delivered) seen.delivered++;
            else if (!stopped) {
              const told = f.ledger.db.prepare('SELECT COUNT(*) FROM steers WHERE op_id=?').pluck().get(`approval-result:${id}`) as number;
              const alerted = f.ledger.db.prepare('SELECT COUNT(*) FROM inbox_items WHERE id=?').pluck().get(`approval-exec:${id}`) as number;
              const expired = cards().find((c) => c.id === id)?.status === 'expired';
              expect(told + alerted > 0 || expired, `批了没做也没说（${e}）`).toBe(true);
              seen.notSent++;
            }
            if (!wasStopped && stopped && !delivered) seen.stoppedMidway++;
          }
        }
        stopIn = 0;
      }
      const now = sent().slice(start);
      if (stopped) expect(acted(), `停了以后还往外发（${e}）`).toBe(quiet);
      // 一张批过的卡最多换一次外发。
      expect(now.length).toBeLessThanOrEqual(cards().filter((c) => c.status === 'approved').length);
      const copies = now.flatMap((c) => (c.args.paths as string[] | undefined) ?? []);
      expect(new Set(copies).size).toBe(copies.length);
      for (const copy of copies) expect(readFileSync(copy, 'utf8')).toBe(frozen.get(copy));
    }
    expect(browser.calls().filter((c) => c.tool === 'browser_file_upload:refused')).toEqual([]);
  }, { runs: 60, seed: 3 });
  for (const [name, count] of Object.entries(seen)) expect(count, name).toBeGreaterThan(0);
  expect(places.size).toBe(PLACES.length);
}, 120_000);
