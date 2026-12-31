import { expect, it } from 'vitest';
import { apiModels } from '../../src/agent/brain/api-models.ts';
import { CustomModels } from '../../src/agent/brain/custom.ts';
import { addWorkerUsage, quotaSample } from '../../src/metrics/calls.ts';
import { usageView } from '../../src/settings/usage-view.ts';
import { resultCard } from '../../src/ui/result-card.ts';
import { handoffText, takeOver } from '../../src/workers/takeover.ts';
import { workerName } from '../../src/workers/task-dir.ts';
import { present } from '../helpers.ts';
import { fixture } from '../m3-fixture.ts';
import { forAll } from './kit.ts';

it('自定义模型怎么增删，还在的那些在各处给人看的字里都不露内部 id', async () => {
  const f = fixture(); const models = new CustomModels(f.ledger.db, {} as never);
  const config = { ...f.config, models: { ...f.config.models, router: null } };
  const live = { config: f.config, workers: f.workers, watchdog: { budget: { tokens: 1e9, day_tokens: null } } } as never;
  const seen = { live: 0, unnamed: 0, removed: 0 };
  let n = 0;
  await forAll((g) => g.list(() => ({ label: g.pick(['', '我的模型', 'GLM 5']), model: g.pick(['glm-5', 'qwen3-max']), remove: g.bool() && g.bool() }), 1, 3), (list) => {
    f.ledger.db.exec('SAVEPOINT names');
    try {
      const added = list.map((m) => {
        const id = `api-${(n++).toString(16).padStart(8, '0')}`;
        f.ledger.db.prepare("INSERT INTO brain_models(id,api,url,full_url,model,label,max_tokens,created_at) VALUES(?,'openai-completions','http://x',0,?,?,100,?)").run(id, m.model, m.label, new Date().toISOString());
        f.workers.workers[id] = { adapter: 'yuan-agent', executable: 'bundled', model: id };
        const ticket = f.tickets.dispatch(`n${n}`, { title: 'n', goal: 'g', repo: null, taskDir: f.d, worker: id, threadId: 'thr-main', nodeId: 'mac', completion: [] } as never);
        const a = present(f.tickets.latest(ticket.id));
        addWorkerUsage(f.ledger, ticket.id, { input: 100, cache_read: 0, cache_write: 0, output: 10 } as never, { provider: id, model: m.model, month: '2026-12' });
        quotaSample(f.ledger, { who: id, window: 'primary', windowMins: 300, usedPct: 10, resetsAt: null });
        quotaSample(f.ledger, { who: `brain:${id}`, window: 'primary', windowMins: 300, usedPct: 10, resetsAt: null });
        return { ...m, id, ticket: ticket.id, assignment: a.id };
      });
      for (const m of added) if (m.remove) f.ledger.db.prepare('DELETE FROM brain_models WHERE id=?').run(m.id);
      const gone = added.filter((m) => m.remove).map((m) => m.id);
      const usage = usageView({ ledger: f.ledger, live, apiModels: () => apiModels(config, models) }, { range: '7d' });
      const labels = [...usage.quotas.map((q) => q.label), ...usage.families.map((x) => x.label), ...usage.models.map((m) => m.label), ...usage.roles.map((r) => r.label), ...usage.calendar.families.map((x) => x.label)];
      const texts: Record<string, string> = { 用量页: labels.join('\n') };
      for (const m of added.filter((x) => !x.remove)) {
        const shown = m.label || m.model;
        expect(workerName(f.ledger, m.id)).toBe(shown);
        expect(labels).toContain(shown);
        const card = present(resultCard(f.ledger, m.ticket));
        expect(card.plain?.worker).toBe(shown);
        texts[`回执 ${m.id}`] = JSON.stringify(present(f.tickets.view(m.ticket)).wording);
        texts[`交接包 ${m.id}`] = handoffText(f.ledger, present(f.tickets.get(m.ticket)) as never);
        const switched = takeOver({ ledger: f.ledger, prepare: () => { throw new Error('用不到'); } }, m.ticket, 'fake');
        expect(switched.ok).toBe(true);
        texts[`换人 ${m.id}`] = switched.text;
        expect(texts[`交接包 ${m.id}`]).toContain(shown);
        expect(switched.text).toContain(shown);
        seen.live++; if (!m.label) seen.unnamed++;
      }
      for (const [where, text] of Object.entries(texts)) for (const m of added) if (!gone.includes(m.id)) expect(text, where).not.toContain(m.id);
      seen.removed += gone.length;
    } finally { f.ledger.db.exec('ROLLBACK TO names'); f.ledger.db.exec('RELEASE names'); for (const id of Object.keys(f.workers.workers)) if (id.startsWith('api-')) Reflect.deleteProperty(f.workers.workers, id); }
  }, { runs: 25, seed: 2 });
  expect(seen.live).toBeGreaterThan(20);
  expect(seen.unnamed).toBeGreaterThan(5);
  expect(seen.removed).toBeGreaterThan(3);
});
