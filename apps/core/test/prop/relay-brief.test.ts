import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { canRead, resolveHands } from '../../src/agent/hands/paths.ts';
import { archiveInbound, assignTools, botTicket, enqueueBot } from '../../src/bots/assign.ts';
import { stepDirs } from '../../src/bots/relay.ts';
import { Ledger, type Inbound } from '../../src/ledger/db.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { testConfig } from '../helpers.ts';
import { forAll } from './kit.ts';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-prop-relay-')));
const config = testConfig(dir, 'http://127.0.0.1:9');
const ledger = new Ledger(dir);
const db = ledger.db;
db.pragma('synchronous = OFF');
afterAll(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
for (const [id, name] of [['b1', '调研'], ['b2', '写 作']] as const) {
  db.prepare("INSERT INTO bots(id,name,role,status,created_at) VALUES (?,?,'岗','live','t')").run(id, name);
  db.prepare("INSERT INTO conversations(id,kind,bot_id,position,created_at) VALUES (?,'bot',?,?,'t')").run(`c-${id}`, id, id === 'b1' ? 1 : 2);
}
class Capture extends MemoryWriter {
  readonly texts: string[] = [];
  override taskEvent(text: string) { this.texts.push(text); return undefined as never; }
}

it('清单里每一步，头一次派、被打回重做、问答后续做，任务书都给出存在且下一步读得到的目录', async () => {
  const writer = new Capture({ dataDir: dir, deviceId: config.agent.device_id, timezone: config.timezone });
  const hands = resolveHands(dir, config);
  let serial = 0; const seen = { resumed: 0, redo: 0, cell: 0, briefs: 0 };
  await forAll((d) => ({ title: d.text(['录屏', '周报', ' ', '/', '..', 'a'], 4) || '无题', steps: d.list(() => ({ bot: d.pick(['b1', 'b2']), asks: d.int(0, 2), redo: d.bool(), ended: d.bool() }), 1, 3) }), async ({ title, steps }) => {
    const run = serial++;
    const plan: { title: string; project_dir: string | null } = { title, project_dir: null };
    for (const [k, step] of steps.entries()) {
      let prior: ReturnType<typeof botTicket>;
      for (let attempt = 0; attempt <= (step.redo ? 1 : 0); attempt++) {
        const bot = { id: step.bot, name: step.bot === 'b1' ? '调研' : '写 作', conv: `c-${step.bot}` };
        const dirs = stepDirs(ledger, plan, bot.name, prior);
        plan.project_dir ??= dirs.project_dir;
        if (dirs.task_dir !== dirs.project_dir) seen.cell++;
        const op = `op-${run}-${k}-${attempt}`;
        const id = enqueueBot(ledger, { bot, thread: 'th', turn: 'turn', src: [], via: 'web', op, title, goal: '做', deliverable: '稿', acceptance: ['好'], relay: { plan: `p${run}`, key: `k${k}` }, dirs, upstream: [] });
        const brief = () => {
          const row = db.prepare("SELECT * FROM inbound WHERE ticket_id=? AND source='assign' ORDER BY rowid DESC LIMIT 1").get(id) as Inbound;
          archiveInbound(ledger, writer, row);
          const text = writer.texts.at(-1) ?? '';
          const where = /文件都写到 (.*?)，临时下载/.exec(text)?.[1];
          expect(where, text).toBeDefined();
          const path = where as string;
          expect(isAbsolute(path)).toBe(true);
          expect(path).toBe(dirs.task_dir);
          expect(statSync(path).isDirectory()).toBe(true);
          writeFileSync(join(path, 'out.md'), 'x');
          expect(canRead(hands, join(realpathSync(path), 'out.md'))).toBe(true);
          seen.briefs++;
        };
        brief();
        for (let q = 0; q < step.asks; q++) {
          db.prepare("UPDATE tickets SET status='waiting_user' WHERE id=?").run(id);
          const answer = assignTools({ ledger, writer, dataDir: dir, deviceId: config.agent.device_id, turnId: `${op}-${q}`, threadId: 'th', via: () => 'web', srcEventIds: () => [], changed: () => {} })
            .find((t) => t.name === 'answer_bot');
          await answer?.execute('c', { ticket: id, answer: `答${q}` });
          brief(); seen.resumed++;
        }
        if (attempt || step.ended) db.prepare("UPDATE tickets SET status='ended' WHERE id=?").run(id);
        prior = botTicket(ledger, id);
        if (attempt) seen.redo++;
      }
    }
  }, { runs: 40 });
  for (const [name, count] of Object.entries(seen)) expect(count, name).toBeGreaterThan(10);
});
