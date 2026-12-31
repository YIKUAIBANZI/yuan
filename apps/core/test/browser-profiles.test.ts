import { mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { platform } from '../src/platform/index.ts';
import { profileScanner } from '../src/settings/browser-profiles.ts';
import { installBrowsers, browserApp, browserBundle } from './helpers.ts';

// 假的 home：照这个系统放浏览器和它们的资料。
function fakeHome(apps: string[], states: Record<string, unknown>) {
  const home = mkdtempSync(join(tmpdir(), 'yuan-bp-'));
  const file = installBrowsers(home, apps);
  for (const [data, state] of Object.entries(states)) {
    mkdirSync(dirname(file(data)), { recursive: true });
    writeFileSync(file(data), typeof state === 'string' ? state : JSON.stringify(state));
  }
  const log: { type: string; browser: string; reason: string }[] = [];
  return { home, file, log, scan: profileScanner((e) => log.push(e), platform.desktop({ dataDir: home, env: {} }).chrome, home) };
}
const cache = (info_cache: unknown) => ({ profile: { info_cache } });

it('多个浏览器多个 Profile：目录名、显示名、邮箱（没有就不带），按目录名排', () => {
  const h = fakeHome(['Google Chrome', 'Microsoft Edge'], {
    'Google/Chrome': cache({ 'Profile 10': { name: '十号' }, 'Profile 2': { name: '工作', user_name: '' }, Default: { name: '个人', user_name: 'me@example.com', avatar_icon: 'x' } }),
    'Microsoft Edge': cache({ Default: { name: 'Edge 个人' } }),
  });
  expect(h.scan()).toStrictEqual([
    { id: 'chrome/Default', group: 'Chrome', app: browserApp(h.home, 'Google Chrome'), bundle: browserBundle('com.google.Chrome'), dir: 'Default', name: '个人', email: 'me@example.com' },
    { id: 'chrome/Profile 2', group: 'Chrome', app: browserApp(h.home, 'Google Chrome'), bundle: browserBundle('com.google.Chrome'), dir: 'Profile 2', name: '工作' },
    { id: 'chrome/Profile 10', group: 'Chrome', app: browserApp(h.home, 'Google Chrome'), bundle: browserBundle('com.google.Chrome'), dir: 'Profile 10', name: '十号' },
    { id: 'edge/Default', group: 'Edge', app: browserApp(h.home, 'Microsoft Edge'), bundle: browserBundle('com.microsoft.edgemac'), dir: 'Default', name: 'Edge 个人' },
  ]);
  expect(h.log).toEqual([]);
});

it('应用没装、装了但没有 Local State：都不列，也不算出错', () => {
  const h = fakeHome(['Brave Browser', 'Google Chrome'], { Vivaldi: cache({ Default: { name: '没装' } }), 'Google/Chrome': cache({ Default: { name: '在' } }) });
  expect(h.scan().map((p) => p.id)).toEqual(['chrome/Default']);
  expect(h.log).toEqual([]);
});

it('某一家读不懂：跳过它、别家照常；日志记一次，不带邮箱和文件内容；原文件内容和修改时间没动', () => {
  const secret = 'secret-owner@example.com';
  const states = {
    'Google/Chrome': cache({ Default: { name: '好的', user_name: secret } }),
    'Google/Chrome Beta': `{"u": ${secret}}`,
    'Microsoft Edge': { profile: { last_used: secret } },
    'BraveSoftware/Brave-Browser': cache({ Default: { name: 7, user_name: secret } }),
  };
  const h = fakeHome(['Google Chrome', 'Google Chrome Beta', 'Microsoft Edge', 'Brave Browser'], states);
  const old = new Date('2020-01-02T03:04:05Z');
  for (const data of Object.keys(states)) utimesSync(h.file(data), old, old);
  const before = Object.keys(states).map((d) => readFileSync(h.file(d), 'utf8'));

  expect(h.scan().map((p) => p.id)).toEqual(['chrome/Default']);
  expect(h.scan().map((p) => p.id)).toEqual(['chrome/Default']);
  expect(h.log.map((e) => e.browser).sort()).toEqual(['brave', 'chrome-beta', 'edge']);
  expect(JSON.stringify(h.log)).not.toMatch(/secret|example\.com|profile"|info_cache/);

  expect(Object.keys(states).map((d) => readFileSync(h.file(d), 'utf8'))).toEqual(before);
  expect(Object.keys(states).map((d) => statSync(h.file(d)).mtimeMs)).toEqual(Array(4).fill(old.getTime()));
});
