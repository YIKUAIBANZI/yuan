import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, expect, it } from 'vitest';
import type { BotView } from '@yuan/shared';
import { Bots } from '../src/bots/service.ts';
import { mountBots } from '../src/http/bots.ts';
import { Ledger } from '../src/ledger/db.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { yuanFixture } from './agent-helpers.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function rig() {
  const f = yuanFixture({ brains: { claude: new ScriptedBrain('claude', () => 'c'), codex: new ScriptedBrain('codex', () => 'x') } });
  f.yuan.chain.setChain(['claude', 'codex', 'deepseek']);
  const bots = new Bots({ ledger: f.ledger, dataDir: f.dataDir, workers: loadWorkers(join(f.dataDir, 'config/workers.yaml')), model: async () => '[]', stop: async () => undefined, emit: () => {} });
  const bot = await bots.create({ name: '记账', role: '帮主人记账。' }) as BotView;
  const app = new Hono(); mountBots(app, bots, () => {});
  const patch = (body: unknown) => app.request(`/api/bots/${bot.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const listed = async () => ((await (await app.request('/api/bots')).json()) as { bots: BotView[] }).bots.find((b) => b.id === bot.id);
  return { f, bots, bot, patch, listed };
}

it('PATCH 设上 brain，GET /api/bots 带着；新建的 bot 是跟元', async () => {
  const { bot, patch, listed } = await rig();
  expect(bot.brain).toBeNull();
  const res = await patch({ brain: { brain: 'codex', model: 'gpt-x', effort: 'high' } });
  expect(res.status).toBe(200);
  expect(((await res.json()) as BotView).brain).toEqual({ brain: 'codex', model: 'gpt-x', effort: 'high' });
  expect((await listed())?.brain).toEqual({ brain: 'codex', model: 'gpt-x', effort: 'high' });
});

it('设 null 回到跟元；只改别的字段不动 brain', async () => {
  const { patch, listed } = await rig();
  await patch({ brain: { brain: 'codex', model: 'gpt-x', effort: 'high' } });
  await patch({ role: '新的岗位。' });
  expect((await listed())?.brain).toEqual({ brain: 'codex', model: 'gpt-x', effort: 'high' });
  expect((await patch({ brain: null })).status).toBe(200);
  expect((await listed())?.brain).toBeNull();
});

it('不在元的次序里的家是 400，原值不变', async () => {
  const { patch, listed } = await rig();
  await patch({ brain: { brain: 'codex', model: null, effort: null } });
  const res = await patch({ brain: { brain: 'kimi', model: null, effort: null } });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toBe('没连上这家');
  expect((await listed())?.brain).toEqual({ brain: 'codex', model: null, effort: null });
});

it('model 为 null 时 effort 存成 null', async () => {
  const { patch } = await rig();
  const res = await patch({ brain: { brain: 'codex', model: null, effort: 'high' } });
  expect(((await res.json()) as BotView).brain).toEqual({ brain: 'codex', model: null, effort: null });
});

it('挑 deepseek：model、effort 一律存 null', async () => {
  const { patch } = await rig();
  const res = await patch({ brain: { brain: 'deepseek', model: 'some', effort: 'high' } });
  expect(res.status).toBe(200);
  expect(((await res.json()) as BotView).brain).toEqual({ brain: 'deepseek', model: null, effort: null });
});

it('字段不齐或多了是 400', async () => {
  const { patch, listed } = await rig();
  expect((await patch({ brain: { brain: 'codex' } })).status).toBe(400);
  expect((await patch({ brain: { brain: 'codex', model: null, effort: null, extra: 1 } })).status).toBe(400);
  expect((await patch({ brain: { brain: '', model: null, effort: null } })).status).toBe(400);
  expect((await listed())?.brain).toBeNull();
});

it('迁移 0053：新库里 bots 有 brain、model、effort 三列，旧 bot 行升级后 brain 是 null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-mig-')); dirs.push(dir);
  const db = new Database(join(dir, 'ledger.db'));
  const migrations = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(migrations).filter((f) => Number(f.slice(0, 4)) <= 52).sort()) db.exec(readFileSync(new URL(f, migrations), 'utf8'));
  db.pragma('user_version = 52');
  db.prepare("INSERT INTO bots(id,name,role,status,created_at) VALUES('bot-1','记账','帮主人记账','live','2026-12-04T00:00:00Z')").run();
  db.close();
  const ledger = new Ledger(dir);
  try {
    expect(ledger.db.pragma('user_version', { simple: true })).toBeGreaterThanOrEqual(53);
    const cols = (ledger.db.prepare('PRAGMA table_info(bots)').all() as { name: string; dflt_value: string | null }[]).filter((c) => ['brain', 'model', 'effort'].includes(c.name));
    expect(cols.map((c) => c.name).sort()).toEqual(['brain', 'effort', 'model']);
    expect(ledger.db.prepare('SELECT id,name,brain,model,effort FROM bots').all()).toEqual([{ id: 'bot-1', name: '记账', brain: null, model: null, effort: null }]);
  } finally { ledger.db.close(); }
});
