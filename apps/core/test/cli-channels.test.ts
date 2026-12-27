import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChannelView } from '@yuan/shared';
import { runChannelsLogin, runOpen, runSecretSet } from '../src/cli/channels.ts';
import { yuanCommand } from '../src/command.ts';
import { Ledger } from '../src/ledger/db.ts';
import { createCore } from '../src/start.ts';
import { saveConfig, testConfig } from './helpers.ts';
import { normalizeCode, readPairCode } from '../src/pairing.ts';

const sink = () => { const lines: string[] = []; return { write: (s: string) => lines.push(s), text: () => lines.join('') }; };
let dir: string;
let server: Server | undefined;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'yuan-cli-')); });
afterEach(() => { server?.closeAllConnections(); server?.close(); server = undefined; rmSync(dir, { recursive: true, force: true }); });

// 按看板的规矩：Host、Origin、cookie、配对码都要对。
async function fakeCore(view: () => Partial<ChannelView>) {
  const seen: string[] = [];
  server = createServer((req, res) => {
    const port = (server?.address() as AddressInfo).port;
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    if (req.headers.host !== `yuan.localhost:${port}`) return json(403, { error: 'Host' });
    if (req.method === 'POST' && req.headers.origin !== `http://yuan.localhost:${port}`) return json(403, { error: 'Origin' });
    seen.push(`${req.method} ${req.url}`);
    if (req.method === 'POST' && req.url === '/api/pair') {
      let raw = ''; req.on('data', (c) => { raw += c; });
      req.on('end', () => json(createHash('sha256').update(normalizeCode((JSON.parse(raw) as { code: string }).code)).digest('hex') === readPairCode(dir)?.hash ? 200 : 401, { session_id: 's' }, { 'set-cookie': `yuan_session_${port}=tok; Path=/; HttpOnly` }));
      return;
    }
    if (req.headers.cookie !== `yuan_session_${port}=tok`) return json(401, { error: '需要看板配对' });
    if (req.method === 'POST' && req.url === '/api/channels/weixin/login') return json(200, {});
    if (req.method === 'GET' && req.url === '/api/channels') return json(200, { channels: [{ id: 'weixin', label: '微信', state: 'needs_scan', owner: null, ...view() }], last_via: null });
    json(404, {});
  });
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
  return { port: (server.address() as AddressInfo).port, seen };
}

describe('yuan channels login', () => {
  it('配对、换码、画二维码、连上后打印主人并退出 0', async () => {
    let polls = 0;
    const core = await fakeCore(() => (++polls < 3 ? { qr: 'weixin://qr/abc' } : { state: 'connected', owner: 'wx***9' }));
    const out = sink(); const err = sink();
    const code = await runChannelsLogin('weixin', { dataDir: dir, port: core.port, pollMs: 10, out, err });
    expect(code).toBe(0);
    expect(core.seen.slice(0, 2)).toEqual(['POST /api/pair', 'POST /api/channels/weixin/login']);
    expect(out.text()).toContain('用手机扫这个码');
    expect(out.text().match(/用手机扫这个码/g)).toHaveLength(1); // 同一个码不重复画
    expect(out.text()).toContain('连上了。主人：wx***9');
  });

  it('超时退出 1', async () => {
    const core = await fakeCore(() => ({ qr: 'q' }));
    const err = sink();
    expect(await runChannelsLogin('weixin', { dataDir: dir, port: core.port, pollMs: 10, timeoutMs: 80, out: sink(), err })).toBe(1);
    expect(err.text()).toContain('超时');
  });

  it('core 没在跑：提示先启动，退出 1', async () => {
    const probe = createServer(); await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as AddressInfo).port; await new Promise((r) => probe.close(r));
    const err = sink();
    expect(await runChannelsLogin('weixin', { dataDir: dir, port, out: sink(), err })).toBe(1);
    expect(err.text()).toBe(`core 没在跑，先 ${yuanCommand(dir, 'start')}\n`);
  });

  it('telegram 不需要扫码：退出 2', async () => {
    expect(await runChannelsLogin('telegram', { dataDir: dir, port: 1, out: sink(), err: sink() })).toBe(2);
  });
});

describe('yuan secret set', () => {
  it('名字不在清单里：退出 2 并列出可用名字，不调用 security', async () => {
    const err = sink(); let spawned = false;
    const code = await runSecretSet('nope', { spawn: async () => { spawned = true; return 0; }, out: sink(), err });
    expect(code).toBe(2);
    expect(spawned).toBe(false);
    expect(err.text()).toContain('telegram-bot-token');
  });

  it('存成功：提示重启 core', async () => {
    const out = sink(); const calls: string[][] = [];
    const code = await runSecretSet('telegram-bot-token', { spawn: async (_c, args) => { calls.push(args); return 0; }, out, err: sink() });
    expect(code).toBe(0);
    expect(out.text()).toBe('存好了：telegram-bot-token。重启 core 生效。\n');
    expect(calls).toHaveLength(1);
  });

  it('security 失败：退出 1', async () => {
    expect(await runSecretSet('brave-key', { spawn: async () => 44, out: sink(), err: sink() })).toBe(1);
  });
});

const closedPort = async () => {
  const probe = createServer(); await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port; await new Promise((r) => probe.close(r)); return port;
};

describe('yuan open', () => {
  it('带一次性码打开看板，这张码真能在 core 上换到会话', async () => {
    const config = testConfig(dir, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(dir, config);
    const core = await createCore({ dataDir: dir, env: {}, port: 0, output: () => {} });
    try {
      const opened: string[][] = []; const out = sink();
      expect(await runOpen({ dataDir: dir, port: core.port, spawn: async (command, args) => { opened.push([command, ...args]); return 0; }, out, err: sink() })).toBe(0);
      expect(out.text()).toBe('看板在浏览器里打开了。\n');
      const [command, url] = opened[0] ?? [];
      expect(command).toBe('open');
      const code = url?.match(new RegExp(`^http://yuan\\.localhost:${core.port}/#pair=([0-9A-Z-]+)$`))?.[1];
      expect(code).toBeDefined();
      // fetch 会丢掉 Host 头，看板又只认 yuan.localhost，所以用 node:http。
      const host = `yuan.localhost:${core.port}`;
      const paired = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: core.port, path: '/api/pair', method: 'POST', headers: { Host: host, Origin: `http://${host}`, 'content-type': 'application/json' } }, (res) => { res.resume(); resolve(res); });
        req.on('error', reject); req.end(JSON.stringify({ code }));
      });
      expect(paired.statusCode).toBe(200);
      expect(paired.headers['set-cookie']?.[0]).toMatch(new RegExp(`^yuan_session_${core.port}=`));
      const ledger = new Ledger(dir);
      expect(ledger.db.prepare('SELECT count(*) AS n FROM board_sessions').get()).toEqual({ n: 1 });
      ledger.close();
    } finally { await core.close(); }
  });

  it('浏览器没打开：说一句、退出 1，不说打开了', async () => {
    const config = testConfig(dir, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(dir, config);
    const core = await createCore({ dataDir: dir, env: {}, port: 0, output: () => {} });
    try {
      const out = sink(); const err = sink();
      expect(await runOpen({ dataDir: dir, port: core.port, spawn: async () => 1, out, err })).toBe(1);
      expect(err.text()).toBe('浏览器没打开。\n');
      expect(out.text()).toBe('');
    } finally { await core.close(); }
  });

  it('core 没在跑：给出能从任何目录跑的启动命令，退出 1，不调浏览器', async () => {
    const err = sink(); let spawned = false;
    expect(await runOpen({ dataDir: dir, port: await closedPort(), spawn: async () => { spawned = true; return 0; }, out: sink(), err })).toBe(1);
    expect(err.text()).toBe(`core 没在跑，先 ${yuanCommand(dir, 'start')}\n`);
    expect(spawned).toBe(false);
  });
});
