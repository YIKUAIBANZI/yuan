import { expect, test, vi } from 'vitest';
import { repoNotesFile, noteRepo } from '../../src/memory/repo-notes.ts';
import { syncTastePrompt, tasteJob } from '../../src/taste/job.ts';
import { createGate } from '../fakes/fake-llm.ts';
import { forgetRig } from './memory-forget-rig.ts';

vi.setConfig({ testTimeout: 30000 });
const until = async (check: () => boolean) => { while (!check()) await new Promise(r => setTimeout(r, 10)); };
const env = { YUAN_TEST_KEY: 'fake' };

test.fails('品味归纳等模型时忘掉的话，归纳完不会写回账本', async () => {
  const f = forgetRig(); syncTastePrompt(f.ledger);
  const u = f.heard('别再提暗号甲');
  const gate = createGate();
  f.fake.plan.push({ gate, text: JSON.stringify({ rules: [{ domain: 'communication', rule: '某事不要提', support: [{ ref: u.event_id, kind: 'correct', quote: '暗号甲' }] }] }) });
  const job = tasteJob({ ...f, env, now: () => new Date(), signal: new AbortController().signal });
  await until(() => f.fake.requests.length === 1);
  f.forget(['暗号甲']);
  gate.release(); await job;
  const rows = [...f.ledger.db.prepare('SELECT detail AS t FROM feedback').all(), ...f.ledger.db.prepare('SELECT evidence AS t FROM taste_rules').all()];
  expect(JSON.stringify(rows)).not.toContain('暗号甲');
});

test.fails('仓库经验等模型时忘掉的行，写完不会回到文件和历史里', async () => {
  const f = forgetRig(); const repo = '/tmp/prop-repo'; const file = repoNotesFile(repo); const now = new Date().toISOString();
  f.writer.writeRepoNotes(file, `# ${repo}\n- 暗号甲要先跑 <!-- m:rn1 tkt:old at:2026-11-01 -->\n`, []);
  f.ledger.db.prepare("INSERT INTO episodes(id,title,status,opened_at,first_inbound) VALUES('ep','事','accepted',?,'x')").run(now);
  f.ledger.db.prepare("INSERT INTO tickets(id,title,goal,status,outcome,mandate,episode_id,created_at,updated_at) VALUES('tk','改','改','ended','done',?,'ep',?,?)").run(JSON.stringify({ repo, src_event_ids: [] }), now, now);
  f.ledger.db.prepare("INSERT INTO inbound(id,source,ticket_id,body,created_at,processed) VALUES('w','worker','tk',?,?,1)").run(JSON.stringify({ verdict: 'pass', verification: [{ criterion: 'c', status: 'pass' }] }), now);
  const gate = createGate();
  f.fake.plan.push({ gate, text: JSON.stringify({ ops: [{ op: 'add', text: '装依赖再跑测试' }] }) });
  const job = noteRepo({ config: f.config, env, dataDir: f.dataDir, ledger: f.ledger, writer: f.writer, now: () => new Date() });
  await until(() => f.fake.requests.length === 1);
  f.forget(['暗号甲']);
  expect(f.writer.readMemory(file).text).not.toContain('暗号甲');
  gate.release(); await job;
  expect(f.writer.readMemory(file).text + f.git('log', '-p', '--all')).not.toContain('暗号甲');
});
