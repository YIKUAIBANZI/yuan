import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { browserBuiltin, browserGuard } from '../../src/agent/mcp-browser.ts';
import { chromeBuiltin } from '../../src/agent/mcp-chrome.ts';
import { startMcp, type Builtin } from '../../src/agent/mcp.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { addTaskGrant, grantDetail } from '../../src/ledger/task-grants.ts';
import { externalToolExecutor, WorkerTools } from '../../src/workers/worker-tools.ts';
import { env } from './mcp-rig.ts';
import { product } from './kit.ts';

const BROWSER = fileURLToPath(new URL('../fakes/fake-browser-mcp.ts', import.meta.url));
const SITES = () => ({ default: 'allow' as const, rules: [] });

function viaSocket(socket: string, token: string, name: string, args: object) {
  return new Promise<string>((resolve, reject) => {
    const req = request({ socketPath: socket, path: '/w', method: 'POST', agent: false, headers: { authorization: `Bearer ${token}` } }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve((JSON.parse(body) as { result: { content: { text: string }[] } }).result.content[0]?.text ?? ''));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
  });
}

it('元和工人、自带浏览器和主人的 Chrome、文件放在哪儿：批过的文件都传得出去', async () => {
  const seen = { yuan: 0, card: 0, granted: 0 };
  // 工人拿不到主人的 Chrome（那台只给元自己用）。
  const callers = { browser: ['元', '工人批卡', '工人临时授权'], chrome: ['元'] } as const;
  for (const backend of ['browser', 'chrome'] as const) {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-mcp-up-')));
    mkdirSync(join(dataDir, 'config'));
    // 各自用线上那份的备副本办法，只把起进程和认网站换成假的。
    const real = backend === 'browser' ? browserBuiltin(dataDir, SITES, { isOpen: () => false } as never) : chromeBuiltin(dataDir, SITES, { urlOf: () => undefined } as never);
    const builtin: Builtin = { name: real.name, label: real.label, page: true, ...(real.stage && { stage: real.stage }), command: process.execPath, args: [BROWSER], guard: browserGuard(SITES) };
    const hub = await startMcp({ dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, callbackUrl: () => 'http://localhost/cb', log: () => undefined, catalog: [], builtins: [builtin], approve: async () => ({ allow: true, reason: '' }) });
    // 和真的 Playwright 一样：只读得到它自己的输出目录。
    writeFileSync(join(dataDir, 'allowed-root'), join(dataDir, 'run', backend));
    const ledger = new Ledger(dataDir);
    const workers = new WorkerTools({ hub: () => hub, ledger, event: () => undefined, update: () => undefined });
    const calls = () => (existsSync(join(dataDir, 'browser-calls.jsonl')) ? readFileSync(join(dataDir, 'browser-calls.jsonl'), 'utf8') : '').split('\n').filter(Boolean)
      .map((l) => JSON.parse(l) as { tool: string; args: { paths?: string[] } });
    const uploads = () => calls().filter((c) => c.tool === 'browser_file_upload');
    const places = { '别处临时目录': mkdtempSync(join(tmpdir(), 'yuan-up-src-')), '元的工作区': join(dataDir, 'workspace'), '带空格和中文的目录': join(mkdtempSync(join(tmpdir(), 'yuan up ')), '报 告') };
    let n = 0;
    for (const [caller, place, count] of product(callers[backend], Object.keys(places) as (keyof typeof places)[], [1, 2])) {
      const label = `${backend} ${caller} ${place} ${count}`;
      mkdirSync(places[place], { recursive: true });
      const paths = Array.from({ length: count }, (_, i) => { const p = join(places[place], `f${++n}-${i}.csv`); writeFileSync(p, `内容${n}-${i}`); return realpathSync(p); });
      const before = uploads().length;
      await hub.call(backend, 'browser_navigate', { url: 'https://ok.com/' });
      if (caller === '元') {
        const tool = hub.tools(env()).find((t) => t.name === `mcp__${backend}__browser_file_upload`);
        await tool?.execute('1', { paths } as never);
        seen.yuan++;
      } else {
        const id = `tkt-${n}`;
        ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES (?,'t','g','running','{}','now','now')").run(id);
        const granted = caller === '工人临时授权';
        if (granted) addTaskGrant(ledger, `apr-${n}`, id, grantDetail(`asg-${n}`, { grant: { can: 'tool', tool: 'browser', site: 'ok.com', files: paths }, scope: 'ticket', why: 'w' }), 'now');
        const grant = await workers.open({ ticketId: id, assignmentId: `asg-${n}`, tmp: mkdtempSync('/tmp/yt-up-'), allow: ['browser'], ...(granted && { own: [] }) });
        if (!grant) throw new Error('没开口');
        await viaSocket(grant.socket, grant.token, 'browser__browser_file_upload', { paths });
        grant.close();
        const card = ledger.db.prepare('SELECT detail FROM approvals WHERE ticket_id=?').get(id) as { detail: string } | undefined;
        expect(card !== undefined, label).toBe(!granted);
        if (card) { await externalToolExecutor(() => hub)({ detail: JSON.parse(card.detail), signal: new AbortController().signal, ticket: { id, title: 't' } } as never); seen.card++; } else seen.granted++;
      }
      const sent = uploads().slice(before);
      expect(sent, label).toHaveLength(1);
      const got = sent[0]?.args.paths ?? [];
      expect(got.map((p) => [basename(p), readFileSync(p, 'utf8')]), label).toEqual(paths.map((p) => [basename(p), readFileSync(p, 'utf8')]));
      for (const p of got) expect(p.startsWith(join(dataDir, 'run', backend)), label).toBe(true);
      hub.release('turn-1');
    }
    ledger.close(); await hub.close();
  }
  expect(seen).toEqual({ yuan: 12, card: 6, granted: 6 });
});
