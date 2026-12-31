import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { createCore } from '../src/start.ts';
import { platform } from '../src/platform/index.ts';
const [dataDir, phase, scene = 'normal', log] = process.argv.slice(2);
if (!dataDir) throw new Error('missing temporary dataDir');
if (phase === 'seed') {
  const ledger = new Ledger(dataDir);
  const ticket = new Tickets(ledger).dispatch('dispatch:kill-turn:1', { completion: [], title: 'kill test', goal: 'fake goal', repo: join(dataDir, 'repo'), worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
  process.stdout.write(`COMMITTED:${ticket.id}\n`);
  setInterval(() => {}, 1000);
} else {
  const core = await createCore({ dataDir, orphanTmpRoot: join(dataDir, 'run/orphan-tmp'), env: { PATH: process.env.PATH, HOME: dataDir }, port: 0,
    workerCommand: { command: process.execPath, args: [fileURLToPath(new URL('./fake-acp-agent.ts', import.meta.url)), scene, log ?? join(dataDir, 'rpc.jsonl')] } });
  const stop = () => { void core.close().then(() => process.exit(0)); };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, stop);
  platform.service.onStopRequest(dataDir, stop);
}
