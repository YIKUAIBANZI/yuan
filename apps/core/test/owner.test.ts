import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, expect, it } from 'vitest';
import { readSoul } from '../src/agent/prompt.ts';
import { Ledger } from '../src/ledger/db.ts';
import type { SettingsDeps } from '../src/settings/http.ts';
import { mountOwner } from '../src/settings/owner.ts';
import { FACTORY } from '../src/soul.ts';
import { testConfig, testLive } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

const ledgers: Ledger[] = [];
afterEach(() => { for (const l of ledgers.splice(0)) l.close(); });

function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-owner-'));
  const live = testLive(testConfig(dataDir, 'http://127.0.0.1:9'));
  const ledger = new Ledger(dataDir); ledgers.push(ledger);
  const app = new Hono(); mountOwner(app, { ledger, live, emit: () => undefined } as unknown as SettingsDeps);
  const get = async () => await (await app.request('/api/settings/owner')).json() as unknown;
  const put = (body: unknown) => app.request('/api/settings/owner', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { dataDir, ledger, get, put, soul: () => readSoul(dataDir, ledger).soul };
}
// 出厂那份写的是 Mac，别的系统上换个说法。
const factory = readFileSync(join(FACTORY, 'soul', 'SOUL.md'), 'utf8').trim().replace('他的 Mac 上', platform.info.os === 'mac' ? '他的 Mac 上' : '他的电脑上');

it('称呼：存了读得回来、去掉首尾空白；超过 20 个字回 400 带人话，原来的不变', async () => {
  const r = rig();
  expect(await r.get()).toEqual({ name: '' });
  const saved = await r.put({ name: '  老板 \n' });
  expect([saved.status, await saved.json()]).toEqual([200, { name: '老板' }]);
  expect(await r.get()).toEqual({ name: '老板' });
  expect((await r.put({ name: '字'.repeat(20) })).status).toBe(200);
  const long = await r.put({ name: '字'.repeat(21) });
  expect([long.status, await long.json()]).toEqual([400, { error: '称呼最多 20 个字' }]);
  expect(await r.get()).toEqual({ name: '字'.repeat(20) });
});

it('人设里跟着那一行称呼；清空后那一行没了，也不多出空行', async () => {
  const r = rig();
  expect(r.soul()).toBe(factory);
  await r.put({ name: '老板' });
  expect(r.soul()).toBe(`${factory}\n\n主人叫「老板」，称呼他 老板。`);
  await r.put({ name: '   ' });
  expect(await r.get()).toEqual({ name: '' });
  expect(r.soul()).toBe(factory);
});
