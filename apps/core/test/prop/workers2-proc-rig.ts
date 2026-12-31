// 真 runner、真适配器，工人换成 workers2-agent.mjs。
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpAdapter } from '../../src/workers/acp-adapter.ts';
import { platform } from '../../src/platform/index.ts';
import { fixture } from '../m3-fixture.ts';
import { present, waitFor } from '../helpers.ts';

export function procRig(spec: (dir: string) => Record<string, unknown>, scene = 'normal') {
  const f = fixture(scene, (input) => {
    const file = join(f.d, 'spec.json'); writeFileSync(file, JSON.stringify({ sh: platform.shell.sh(), ...spec(f.d) }));
    return new AcpAdapter({ env: { PATH: process.env.PATH, HOME: f.d }, command: { command: process.execPath, args: [fileURLToPath(new URL('./workers2-agent.mjs', import.meta.url)), file] } }).start(input);
  });
  const settled = async () => { const id = present(f.tickets.latest(f.ticket.id)).id; await waitFor(() => f.runner.settling(id) === null); };
  return { f, settled };
}
