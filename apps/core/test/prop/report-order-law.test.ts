import { expect, it, vi } from 'vitest';
import type { MessagesResponse } from '@yuan/shared';
import { fixture } from '../m3-fixture.ts';
import { createGate } from '../fakes/fake-llm.ts';
import { startInProcessFakeLLM } from '../fakes/in-process-llm.ts';
import { testConfig } from '../helpers.ts';
import { Yuan } from '../../src/agent/yuan.ts';
import { createHttpApp } from '../../src/http/server.ts';
import { product } from './kit.ts';

it('一轮没收尾时到达的汇报，排在这轮回复之后、下一句来话之前，回复存不下也不卡住', async () => {
  const f = fixture();
  await f.auth();
  const fake = startInProcessFakeLLM();
  const config = testConfig(f.d, fake.baseUrl);
  const router = new Yuan({ voiceModel: null, dataDir: f.d, config, ledger: f.ledger, writer: f.writer, workers: f.workers,
    env: { YUAN_TEST_KEY: 'fake' }, emit: e => f.hub.publish(e), retryDelaysMs: [0, 0, 0] });
  const app = createHttpApp({ dataDir: f.d, config, ledger: f.ledger, writer: f.writer, yuan: router, hub: f.hub, port: () => 8765 });
  const cookie = await f.pair();
  const list = async () => ((await (await app.request('http://yuan.localhost:8765/api/messages?thread_id=thr-main', { headers: { Host: 'yuan.localhost:8765', Cookie: cookie } })).json()) as MessagesResponse).messages;
  const say = (text: string) => { f.ledger.recordUser(f.writer.user(text)); router.kick(); };
  const save = f.writer.assistant.bind(f.writer);
  let gate = createGate();
  const rounds = [...product([0, 1, 2], ['无', '汇报前', '汇报后'] as const, [false, true])];
  const seen = { reports: 0, during: 0, failed: 0, mid: 0, second: 0 };
  let tickets = 0;
  try {
    for (const [n, [count, mid, broken]] of rounds.entries()) {
      // 两个入口轮着走。
      const entry = n % 2 === 0 ? 'kick' : 'report';
      gate = createGate();
      const had = fake.requests.length;
      fake.plan.length = 0;
      fake.plan.push({ text: `答${n}`, gate }, { text: `再答${n}` }, { text: `补答${n}` });
      const before = await list();
      say(`问${n}`);
      await vi.waitFor(() => expect(fake.requests.length).toBe(had + 1));
      const spy = broken ? vi.spyOn(f.writer, 'assistant').mockImplementationOnce(() => { throw new Error('回复落盘失败'); }).mockImplementation(save) : null;
      if (mid === '汇报前') say(`插${n}`);
      const titles: string[] = [];
      for (let k = 0; k < count; k++) {
        const title = `活${++tickets}号`; titles.push(title);
        const t = f.tickets.dispatch(`op:${title}`, { title, goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
        f.tickets.event(f.tickets.latest(t.id)?.id as string, 'unknown', {});
        if (entry === 'kick') router.kick(); else router.report(Date.now());
        seen.during++;
      }
      if (mid === '汇报后') say(`插${n}`);
      gate.release();
      await router.settled();
      spy?.mockRestore();

      const all = await list();
      expect(all.map(m => m.device_seq)).toEqual([...all.map(m => m.device_seq)].sort((a, b) => a - b));
      // 旧的那段原样不动，新东西只往后接。
      expect(all.slice(0, before.length).map(m => m.event_id)).toEqual(before.map(m => m.event_id));
      const added = all.slice(before.length).map(m => m.text);
      const reports = added.filter(t => titles.some(title => t.includes(title)));
      for (const title of titles) expect(added.some(t => t.includes(title)), title).toBe(true);
      if (reports.length > 0) {
        const first = added.indexOf(reports[0] as string);
        const users = [`问${n}`, ...mid === '无' ? [] : [`插${n}`]];
        for (const user of users) expect(added.indexOf(user), user).toBeLessThan(first);
        if (!broken) expect(added.indexOf(`答${n}`)).toBeLessThan(first);
        // 插进来的话另开一轮答的话，那句回复排在汇报后面。
        if (!broken && added.includes(`再答${n}`)) { expect(added.indexOf(`再答${n}`)).toBeGreaterThan(first); seen.second++; }
        seen.reports += reports.length; if (broken) seen.failed++; if (mid !== '无') seen.mid++;
      }
    }
  } finally { gate.release(); await router.close(); await fake.close(); }
  expect(rounds).toHaveLength(18);
  expect(seen.during).toBe(18);
  expect(seen.reports).toBeGreaterThanOrEqual(12);
  expect(seen.failed).toBeGreaterThan(2);
  expect(seen.mid).toBeGreaterThan(4);
}, 60_000);
