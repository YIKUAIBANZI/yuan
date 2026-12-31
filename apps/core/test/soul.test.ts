import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import type { TextFileResponse } from '@yuan/shared';
import { mountAgentPage } from '../src/http/agent-page.ts';
import { initDataDir } from '../src/init.ts';
import { Ledger } from '../src/ledger/db.ts';
import { FACTORY, soulPath, soulText, upgradeSoul } from '../src/soul.ts';
import { testConfig } from './helpers.ts';

const ledgers: Ledger[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const l of ledgers.splice(0)) l.close(); });

const factory = readFileSync(join(FACTORY, 'soul', 'AGENTS.md'), 'utf8');
const newDir = () => mkdtempSync(join(tmpdir(), 'yuan-soul-'));
const basePath = (dir: string) => join(dir, 'soul', '.base', 'AGENTS.md');
const read = (path: string) => readFileSync(path, 'utf8');
function put(path: string, text: string) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }

/** 出厂这一版比上一版多了最后这段。 */
const ADDED = factory.slice(factory.indexOf('## 地板'));
const older = factory.slice(0, factory.indexOf('## 地板'));
const TITLE = '# 干活的规矩';
const MINE = '# 我改过的规矩';
/** 造一台升级过来的机器：底稿是旧出厂，他那份是从旧出厂改起的。 */
function upgraded(own: string, base = older) {
  const dir = newDir();
  put(basePath(dir), base); put(soulPath(dir, 'AGENTS.md'), own);
  return dir;
}

it('没改过：读到的是出厂那份，数据目录里不落文件', () => {
  const dir = newDir(); initDataDir(dir);
  expect(soulText(dir, 'AGENTS.md')).toBe(factory);
  expect(existsSync(soulPath(dir, 'AGENTS.md'))).toBe(false);
  expect(existsSync(basePath(dir))).toBe(false);
});

it('在看板改过：读到的是他那份，底稿一直是头一次改时的出厂内容', async () => {
  const dir = newDir(); const config = testConfig(dir, 'http://127.0.0.1:9');
  const ledger = new Ledger(dir); ledgers.push(ledger);
  const app = new Hono();
  mountAgentPage(app, { dataDir: dir, config, ledger, emit: () => {}, skills: () => [] });
  const get = async () => await (await app.request('/api/texts/AGENTS.md')).json() as TextFileResponse;
  const save = async (content: string) => app.request('/api/texts/AGENTS.md', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, base_mtime_ms: (await get()).mtime_ms }) });
  expect(await get()).toMatchObject({ content: factory, mtime_ms: 0 });
  expect((await save('我的规矩\n')).status).toBe(200);
  expect((await save('又改了一次\n')).status).toBe(200);
  expect((await get()).content).toBe('又改了一次\n');
  expect(soulText(dir, 'AGENTS.md')).toBe('又改了一次\n');
  expect(read(basePath(dir))).toBe(factory);
});

it('升级：出厂新加的段落并进他那份，他改的还在，底稿换成现在的出厂', () => {
  const dir = upgraded(older.replace(TITLE, MINE));
  initDataDir(dir); // 启动时做的就是这一步
  expect(soulText(dir, 'AGENTS.md')).toBe(factory.replace(TITLE, MINE));
  expect(soulText(dir, 'AGENTS.md')).toContain(ADDED);
  expect(read(basePath(dir))).toBe(factory);
});

it('升级：旧的纯文字规矩换成基础排版，主人亲自指定过排版时仍按他的来', () => {
  const oldLine = '- 像发消息那样写成句子，不用表格、标题、加粗和清单；他要对比、要步骤时再用。时间、来话渠道、在跑几件，以每轮的「现场」为准。';
  const base = factory.replace(/^- 平时像发消息[\s\S]*?以每轮的「现场」为准。/m, oldLine);
  expect(base).toContain(oldLine);
  const dir = upgraded(base.replace(TITLE, MINE), base);
  upgradeSoul(dir);
  expect(soulText(dir, 'AGENTS.md')).toBe(factory.replace(TITLE, MINE));
  expect(soulText(dir, 'AGENTS.md')).toContain('- **19:30–20:20** 练项目介绍');

  const own = base.replace(oldLine, '- 一律只用纯文字。');
  const custom = upgraded(own, base);
  upgradeSoul(custom);
  expect(soulText(custom, 'AGENTS.md')).toBe(own);
});

it('升级：两边改了同一行，留他的', () => {
  const base = older.replace(TITLE, '# 旧版标题');
  const dir = upgraded(base.replace('# 旧版标题', MINE), base);
  upgradeSoul(dir);
  expect(soulText(dir, 'AGENTS.md')).toBe(factory.replace(TITLE, MINE));
});

it('升级：并完和出厂一样，他那份挪进 backups/soul/，之后跟版本走', () => {
  const dir = upgraded(factory);
  upgradeSoul(dir);
  expect(existsSync(soulPath(dir, 'AGENTS.md'))).toBe(false);
  expect(existsSync(basePath(dir))).toBe(false);
  expect(soulText(dir, 'AGENTS.md')).toBe(factory);
  const [stamp] = readdirSync(join(dir, 'backups', 'soul'));
  const kept = join(dir, 'backups', 'soul', stamp as string);
  expect(read(join(kept, 'AGENTS.md'))).toBe(factory);
  expect(read(join(kept, '.base', 'AGENTS.md'))).toBe(older);
});

it('没有底稿的老文件一个字不动', () => {
  const dir = newDir(); put(soulPath(dir, 'AGENTS.md'), '很早以前的规矩');
  upgradeSoul(dir);
  expect(read(soulPath(dir, 'AGENTS.md'))).toBe('很早以前的规矩');
  expect(existsSync(basePath(dir))).toBe(false);
});

it('git 跑不起来：不抛，两份都没动，日志里记着原始报错', () => {
  const own = older.replace(TITLE, MINE);
  const dir = upgraded(own);
  // 没装命令行工具的 Mac：git 在，但一跑就报错。
  const bin = newDir(); put(join(bin, 'git'), '#!/bin/sh\necho "xcode-select: 没装命令行工具" >&2\nexit 1\n'); chmodSync(join(bin, 'git'), 0o755);
  vi.stubEnv('PATH', bin);
  expect(() => upgradeSoul(dir)).not.toThrow();
  expect(read(soulPath(dir, 'AGENTS.md'))).toBe(own);
  expect(read(basePath(dir))).toBe(older);
  const log = readdirSync(join(dir, 'logs')).map((name) => read(join(dir, 'logs', name))).join('');
  expect(log).toContain('"soul_merge_failed"');
  // Windows 上这个假脚本起不来，记的是找不到 git。
  expect(log).toContain(process.platform === 'win32' ? 'spawnSync git ENOENT' : 'xcode-select: 没装命令行工具');
});
