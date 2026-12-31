import { request } from 'node:http';
import { join } from 'node:path';
import QRCode from 'qrcode';
import type { ChannelsResponse } from '@yuan/shared';
import { yuanCommand } from '../command.ts';
import { loadConfig } from '../config.ts';
import { ensureDataDir } from '../init.ts';
import { zonedTimestamp } from '../memory/archive.ts';
import { BOARD_HOST, createPairCode } from '../pairing.ts';
import { formatReport } from '../metrics/report.ts';
import { platform, type OpenPort } from '../platform/index.ts';
import { SECRET_NAMES, isSecretName, setSecret } from '../secrets.ts';
import type { SpawnInherit } from '../secrets.ts';

type Out = { write(s: string): unknown };
type Io = { out?: Out; err?: Out };

export async function runSecretSet(name: string, { spawn, out = process.stdout, err = process.stderr }: Io & { spawn?: SpawnInherit } = {}): Promise<number> {
  if (!isSecretName(name)) {
    err.write(`不认识的名字：${name}\n可用：${SECRET_NAMES.join('、')}\n`);
    return 2;
  }
  const code = await setSecret(name, { spawn });
  if (code !== 0) { err.write(`没存成（${platform.info.os === 'mac' ? 'security ' : ''}退出码 ${code}）。\n`); return 1; }
  out.write(`存好了：${name}。重启 core 生效。\n`);
  return 0;
}

class CoreDown extends Error {}

type Reply = { status: number; body: string; cookie?: string };

// core 的看板接口要求 Host 是 yuan.localhost:端口、非 GET 带同源 Origin，所以不能直接 fetch 127.0.0.1。
function call(port: number, method: 'GET' | 'POST', path: string, opts: { cookie?: string; json?: unknown } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = opts.json === undefined ? undefined : JSON.stringify(opts.json);
    const req = request({
      host: '127.0.0.1', port, method, path,
      headers: {
        Host: `${BOARD_HOST}:${port}`,
        ...(method === 'POST' ? { Origin: `http://${BOARD_HOST}:${port}`, 'content-type': 'application/json' } : {}),
        ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), cookie: res.headers['set-cookie']?.[0]?.split(';')[0] }));
    });
    req.on('error', (e: NodeJS.ErrnoException) => reject(e.code === 'ECONNREFUSED' ? new CoreDown() : e));
    if (payload) req.write(payload);
    req.end();
  });
}

const openPort = (dataDir: string) => platform.desktop({ dataDir, env: process.env }).open;
const pairUrl = (dataDir: string, port: number) => `http://${BOARD_HOST}:${port}/#pair=${createPairCode(dataDir).code}`;

/** 确认 core 在跑，写一张一次性码，让默认浏览器带着码打开看板；页面拿码换会话。 */
export async function runOpen({ dataDir, port, open = openPort(dataDir), out = process.stdout, err = process.stderr }: Io & { dataDir: string; port?: number; open?: Pick<OpenPort, 'url'> }): Promise<number> {
  const corePort = port ?? loadConfig(join(dataDir, 'config/yuan.yaml')).http.port;
  try { await call(corePort, 'GET', '/api/pair'); }
  catch (error) {
    if (error instanceof CoreDown) { err.write(`core 没在跑，先 ${yuanCommand(dataDir, 'start')}\n`); return 1; }
    throw error;
  }
  try { await open.url(pairUrl(dataDir, corePort)); }
  catch (error) { console.error((error as { stderr?: string }).stderr ?? error); err.write('浏览器没打开。\n'); return 1; }
  out.write('看板在浏览器里打开了。\n');
  return 0;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const up = (port: number) => call(port, 'GET', '/api/pair').then(() => true, (error: unknown) => { if (error instanceof CoreDown) return false; throw error; });

/** 桌面图标走的：core 没在跑就在后台起，等它好了开一扇独立窗口。从图标起的没有终端可看，出错弹消息框。 */
export async function runOpenApp({ dataDir, waitMs = 120_000, pollMs = 300 }: { dataDir: string; waitMs?: number; pollMs?: number }): Promise<number> {
  const open = openPort(dataDir);
  if (!open.window) return runOpen({ dataDir });
  try {
    ensureDataDir(dataDir);
    const { port } = loadConfig(join(dataDir, 'config/yuan.yaml')).http;
    if (!await up(port)) {
      const started = platform.service.startHidden?.({ dataDir, env: process.env });
      for (const until = Date.now() + waitMs; !await up(port);) {
        const last = started?.failed();
        if (last) throw new Error(`元没起来：\n${last}\n\n完整日志：${started?.log}`);
        if (Date.now() > until) throw new Error(`元还没起来。日志：${started?.log}`);
        await sleep(pollMs);
      }
    }
    await open.window(pairUrl(dataDir, port));
    return 0;
  } catch (error) {
    const text = (error as Error).message;
    process.stderr.write(`${text}\n`);
    await open.alert?.(text);
    return 1;
  }
}

export async function runChannelsLogin(id: string, { dataDir, port, timeoutMs = 3 * 60_000, pollMs = 1000, out = process.stdout, err = process.stderr }:
  Io & { dataDir: string; port?: number; timeoutMs?: number; pollMs?: number }): Promise<number> {
  if (id !== 'whatsapp' && id !== 'weixin') { err.write('只有 whatsapp、weixin 需要扫码登录。\n'); return 2; }
  const corePort = port ?? loadConfig(join(dataDir, 'config/yuan.yaml')).http.port;
  try {
    const paired = await call(corePort, 'POST', '/api/pair', { json: { code: createPairCode(dataDir).code } });
    if (paired.status !== 200 || !paired.cookie) throw new Error(`配对失败（${paired.status}）：${paired.body}`);
    const cookie = paired.cookie;
    const started = await call(corePort, 'POST', `/api/channels/${id}/login`, { cookie });
    if (started.status !== 200) throw new Error(`换码失败（${started.status}）：${started.body}`);

    let shown = '';
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { channels } = JSON.parse((await call(corePort, 'GET', '/api/channels', { cookie })).body) as ChannelsResponse;
      const view = channels.find((c) => c.id === id);
      if (view?.state === 'connected') { out.write(`连上了。主人：${view.owner ?? '（未知）'}\n`); return 0; }
      if (view?.qr && view.qr !== shown) {
        shown = view.qr;
        out.write(`用手机扫这个码：\n${await QRCode.toString(view.qr, { type: 'terminal', small: true })}\n`);
      }
      await sleep(pollMs);
    }
    err.write('3 分钟内没扫上，超时了。重新跑一次。\n');
    return 1;
  } catch (error) {
    if (error instanceof CoreDown) { err.write(`core 没在跑，先 ${yuanCommand(dataDir, 'start')}\n`); return 1; }
    throw error;
  }
}

/** 撤回一个对象到旧版本：走运行中的 core，CLI 自己不碰账本。spec 写成 skill:x@2。 */
export async function runRollback(spec: string, { dataDir, port, out = process.stdout, err = process.stderr }: Io & { dataDir: string; port?: number }): Promise<number> {
  const at = spec.lastIndexOf('@');
  const version = Number(spec.slice(at + 1));
  if (at < 1 || !Number.isInteger(version) || version < 1) { err.write('写成 <对象>@<版本>，比如 skill:x@2。\n'); return 2; }
  const artifact = spec.slice(0, at);
  const corePort = port ?? loadConfig(join(dataDir, 'config/yuan.yaml')).http.port;
  try {
    const paired = await call(corePort, 'POST', '/api/pair', { json: { code: createPairCode(dataDir).code } });
    if (paired.status !== 200 || !paired.cookie) throw new Error(`配对失败（${paired.status}）：${paired.body}`);
    const done = await call(corePort, 'POST', '/api/versions/rollback', { cookie: paired.cookie, json: { artifact, version } });
    if (done.status !== 200) { err.write(`没撤成（${done.status}）：${(JSON.parse(done.body) as { error: string }).error}\n`); return 1; }
    out.write(`${artifact} 已撤回到 v${version}，现在是 v${(JSON.parse(done.body) as { version: number }).version}。\n`);
    return 0;
  } catch (error) {
    if (error instanceof CoreDown) { err.write(`core 没在跑，先 ${yuanCommand(dataDir, 'start')}\n`); return 1; }
    throw error;
  }
}

const WEEK_MS = 7 * 86_400_000;

export async function runReport({ dataDir, port, now = new Date(), out = process.stdout, err = process.stderr }: Io & { dataDir: string; port?: number; now?: Date }): Promise<number> {
  const config = loadConfig(join(dataDir, 'config/yuan.yaml'));
  const corePort = port ?? config.http.port;
  const since = new Date(now.getTime() - WEEK_MS);
  const from = since.toISOString(); const to = now.toISOString();
  // 给人看的起止时间按主人的时区，到分钟。
  const local = (d: Date) => zonedTimestamp(d, config.timezone).slice(0, 16).replace('T', ' ');
  try {
    const paired = await call(corePort, 'POST', '/api/pair', { json: { code: createPairCode(dataDir).code } });
    if (paired.status !== 200 || !paired.cookie) throw new Error(`配对失败（${paired.status}）：${paired.body}`);
    const got = await call(corePort, 'GET', `/api/metrics?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { cookie: paired.cookie });
    if (got.status !== 200) { err.write(`没取到（${got.status}）：${(JSON.parse(got.body) as { error: string }).error}\n`); return 1; }
    const body = JSON.parse(got.body) as { metrics: { key: string; value: number | null }[] };
    out.write(`${local(since)} — ${local(now)}\n${formatReport(Object.fromEntries(body.metrics.map((m) => [m.key, m.value])))}\n`);
    return 0;
  } catch (error) {
    if (error instanceof CoreDown) { err.write(`core 没在跑，先 ${yuanCommand(dataDir, 'start')}\n`); return 1; }
    throw error;
  }
}
