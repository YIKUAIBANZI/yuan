import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { mountUpdate } from '../src/settings/update.ts';
import { testConfig, testLive } from './helpers.ts';

const { version: current } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };
const [major, minor, patch] = current.split('.').map(Number) as [number, number, number];
const URL_OF = 'https://github.com/o/r/releases/tag/x';
const released = (tag: string, assets = ['yuan-windows-x64.zip']) => () => new Response(JSON.stringify({ tag_name: tag, html_url: URL_OF, assets: assets.map((name) => ({ name })) }));
const HOUR = 3600_000;

function rig(reply: () => Response, os?: 'mac' | 'windows') {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-update-'));
  const live = testLive(testConfig(dataDir, 'http://127.0.0.1:9'));
  const state = { reply, asked: 0, now: 0 };
  const ask = (async () => { state.asked++; return state.reply(); }) as typeof fetch;
  const app = new Hono(); mountUpdate(app, { dataDir, live }, ask, () => state.now, os);
  const get = async () => { const r = await app.request('/api/settings/update'); return { status: r.status, body: await r.json() as unknown }; };
  const logs = () => readdirSync(join(dataDir, 'logs')).map((n) => readFileSync(join(dataDir, 'logs', n), 'utf8')).join('');
  return { state, get, logs };
}
const only = { status: 200, body: { current } };

it('有更新的版本：回 latest 和 url；版本按数字比，不按字符串', async () => {
  // 次版本号加 10：按字符串比会被当成更旧的（0.12.0 < 0.2.0）。
  for (const latest of [`${major}.${minor + 10}.0`, `${major}.${minor}.${patch + 1}`, `${major + 1}.0.0`]) {
    expect(await rig(released(`v${latest}`)).get()).toEqual({ status: 200, body: { current, latest, url: URL_OF } });
  }
});

it('没有新版只回 current：和现在一样，或者更旧', async () => {
  expect(await rig(released(`v${current}`)).get()).toEqual(only);
  expect(await rig(released('0.0.1')).get()).toEqual(only);
});

it('查不到不报错，只回 current，原始原因进日志', async () => {
  const offline = rig(() => { throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND api.github.com') }); });
  expect(await offline.get()).toEqual(only);
  expect(offline.logs()).toContain('update_check_failed');
  expect(offline.logs()).toContain('ENOTFOUND');
  const missing = rig(() => new Response('{}', { status: 404 }));
  expect(await missing.get()).toEqual(only);
  expect(missing.logs()).toContain('GitHub 回了 404');
});

it('6 小时内只问一次（没问到也一样），过了再问', async () => {
  for (const reply of [released(`v${major + 1}.0.0`), () => new Response('', { status: 500 })]) {
    const r = rig(reply);
    const [a, b] = await Promise.all([r.get(), r.get()]);
    r.state.now = 6 * HOUR - 1;
    expect(await r.get()).toEqual(a);
    expect(b).toEqual(a);
    expect(r.state.asked).toBe(1);
    r.state.now = 6 * HOUR;
    await r.get();
    expect(r.state.asked).toBe(2);
  }
});

it('Windows 上发布里没有 -windows-x64.zip 不算新版', async () => {
  const latest = `v${major + 1}.0.0`;
  expect(await rig(released(latest, ['yuan-mac.dmg']), 'windows').get()).toEqual(only);
  expect(await rig(released(latest, ['yuan-mac.dmg', 'yuan-1-windows-x64.zip']), 'windows').get()).toMatchObject({ body: { latest: `${major + 1}.0.0` } });
  expect(await rig(released(latest, ['yuan-mac.dmg']), 'mac').get()).toMatchObject({ body: { latest: `${major + 1}.0.0` } });
});
