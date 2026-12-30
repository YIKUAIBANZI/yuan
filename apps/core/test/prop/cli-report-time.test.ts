import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { runReport } from '../../src/cli/channels.ts';
import { saveConfig, testConfig } from '../helpers.ts';
import { forAll } from './kit.ts';

const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-report-'));
// 只演看板的两个接口：配对和指标。
const server = createServer((req, res) => { res.setHeader('set-cookie', 's=1'); res.end(req.url?.startsWith('/api/metrics') ? '{"metrics":[]}' : '{}'); });
let port = 0;
beforeAll(async () => { await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); port = (server.address() as { port: number }).port; });
afterAll(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

const zones = ['Asia/Shanghai', 'Asia/Kolkata', 'Asia/Kathmandu', 'Australia/Adelaide', 'Australia/Lord_Howe', 'America/St_Johns', 'America/New_York', 'Europe/London', 'Pacific/Chatham', 'Pacific/Kiritimati', 'Pacific/Niue', 'UTC'];
const wall = (at: Date, timeZone: string) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(at).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};

it('周报表头的起止时间，任何时区任何时刻都是主人当地时间', async () => {
  let shifted = 0;
  await forAll((d) => ({ zone: d.pick(zones), now: Date.UTC(2026, d.int(0, 11), d.int(1, 28), d.int(0, 23), d.int(0, 59), d.int(0, 59)) }), async ({ zone, now }) => {
    const config = testConfig(dir, 'http://127.0.0.1:1'); config.timezone = zone; saveConfig(dir, config);
    let printed = '';
    const out = { write: (s: string) => { printed += s; return true; } } as unknown as NodeJS.WriteStream;
    expect(await runReport({ dataDir: dir, port, now: new Date(now), out, err: out })).toBe(0);
    const since = new Date(now - 7 * 86_400_000);
    expect(printed.split('\n')[0]).toBe(`${wall(since, zone)} — ${wall(new Date(now), zone)}`);
    if (wall(new Date(now), zone) !== wall(new Date(now), 'UTC')) shifted++;
  }, { runs: 150 });
  expect(shifted).toBeGreaterThan(100);
});
