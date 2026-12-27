import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import type { CoreEvent, Via } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { readArchive } from '../src/memory/archive.ts';
import { Yuan } from '../src/agent/yuan.ts';
import type { YuanOptions } from '../src/agent/yuan.ts';
import { acceptInput } from '../src/agent/input.ts';
import type { TurnEnd } from '../src/agent/types.ts';
import { testConfig } from './helpers.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';

// 元的单测夹具：临时数据目录、进程内 FakeLLM、真账本和流水。
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

export function yuanFixture(extra: Partial<YuanOptions> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-agent-'));
  const fake = startInProcessFakeLLM();
  const config = testConfig(dataDir, fake.baseUrl);
  const ledger = new Ledger(dataDir);
  const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: 'Asia/Shanghai' });
  const events: CoreEvent[] = [];
  const ends: TurnEnd[] = [];
  const open = (more: Partial<YuanOptions> = {}) => {
    const y = new Yuan({ dataDir, config, ledger, writer, env: { YUAN_TEST_KEY: 'fake' }, emit: (e) => events.push(e), retryDelaysMs: [0, 0, 0], fillModel: async () => '{"ops":[]}', activityModel: async () => '{"title":null,"result":null}', voiceModel: null, ...extra, ...more });
    y.onTurnEnd((e) => ends.push(e));
    cleanups.push(async () => { await y.close(); });
    return y;
  };
  const yuan = open();
  cleanups.push(async () => { ledger.close(); await fake.close(); });
  const say = (text: string, via: Via = 'web') => acceptInput({ writer, ledger, yuan }, { source: 'chat', via, text });
  const tick = (name: string, text: string) => acceptInput({ writer, ledger, yuan }, { source: 'schedule', scheduleName: name, text });
  const archive = () => readArchive(dataDir, config.agent.device_id);
  const replies = () => archive().filter((e) => e.type === 'assistant_message');
  const turns = () => ledger.db.prepare('SELECT id,via,source,status FROM turns ORDER BY rowid').all() as { id: string; via: string; source: string; status: string }[];
  const sends = () => (ledger.db.prepare("SELECT op_id,payload FROM effects WHERE kind='channel_send' ORDER BY rowid").all() as { op_id: string; payload: string }[])
    .map((r) => ({ op: r.op_id, ...JSON.parse(r.payload) as { via: Via; text: string; proactive: boolean; turn_id: string; files: string[] } }));
  const body = (i: number) => JSON.parse(fake.requests[i]?.body ?? '{}') as { messages: { role: string; content: unknown }[] };
  return { dataDir, fake, config, ledger, writer, events, ends, yuan, open, say, tick, archive, replies, turns, sends, body };
}
