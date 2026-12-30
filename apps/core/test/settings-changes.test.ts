import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { REPORT_MODE_LABELS, type SettingChangesResponse } from '@yuan/shared';
import { settingTools } from '../src/agent/tools/settings.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { Ledger } from '../src/ledger/db.ts';
import { describeChange } from '../src/settings/changes.ts';
import { mountSettings, type SettingsDeps } from '../src/settings/http.ts';
import { applySettings, getSetting, type Live } from '../src/settings/store.ts';
import { present, testConfig } from './helpers.ts';

function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-chg-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:9');
  const ledger = new Ledger(dataDir);
  const fresh = (): Live => ({ config, workers: { workers: {} } as Live['workers'], watchdog: { budget: { tokens: null } } as Live['watchdog'] });
  const live = fresh();
  const deps = { dataDir, ledger, live, emit: () => undefined } as unknown as SettingsDeps;
  const app = new Hono(); mountSettings(app, deps);
  const tools = settingTools(deps)({ turn: { turnId: 'turn-7' } } as ToolEnv);
  const call = async (name: string, args: object) => (await present(tools.find(t => t.name === name)).execute('x', args) as { details: { text: string } }).details.text;
  const changes = async () => (await (await app.request('/api/settings/changes')).json()) as SettingChangesResponse;
  const undo = (id: number) => app.request(`/api/settings/changes/${id}/undo`, { method: 'POST' });
  return { dataDir, config, ledger, live, fresh, call, changes, undo };
}

describe('元在聊天里改设置', () => {
  it('汇报方式：改、列出、撤销、重启后还是原来的', async () => {
    const r = rig(); const orig = r.config.report.default_mode;
    expect(orig).not.toBe('all_done');
    const said = `汇报方式已改为：${REPORT_MODE_LABELS.all_done}`;
    expect(await r.call('change_setting', { setting: 'report_mode', value: 'all_done' })).toContain(`改好了：${said}`);
    expect(r.config.report.default_mode).toBe('all_done');
    const { changes } = await r.changes();
    expect(changes).toEqual([{ id: expect.any(Number), turn_id: 'turn-7', text: said, undone: false }]);
    const res = await r.undo(present(changes[0]).id);
    expect(present(((await res.json()) as SettingChangesResponse).changes[0]).undone).toBe(true);
    expect(r.config.report.default_mode).toBe(orig);
    r.config.report.default_mode = 'mute'; applySettings(r.ledger, r.fresh());
    expect(r.config.report.default_mode).toBe(orig);
    expect((await r.undo(present(changes[0]).id)).status).toBe(200);
    expect((await r.undo(9999)).status).toBe(404);
  });

  it('改名、不休眠、排渠道', async () => {
    const r = rig();
    expect(await r.call('change_setting', { setting: 'name', value: '小元' })).toContain('名称已改为：小元');
    expect(r.config.agent.name).toBe('小元');
    expect(await r.call('change_setting', { setting: 'keep_awake', value: true })).toContain('执行任务时防止休眠：开');
    expect(await r.call('change_setting', { setting: 'channel_order', value: ['weixin', 'telegram'] })).toContain('主动消息先发：微信、Telegram');
    expect((await r.changes()).changes.map(c => c.text)).toEqual(['主动消息先发：微信、Telegram', '执行任务时防止休眠：开', '名称已改为：小元']);
  });

  it('主动：设成 false 能改，流水说「主动：关」，撤销回到默认开', async () => {
    const r = rig();
    expect(getSetting(r.ledger, 'pulse')).toBeUndefined();
    expect(await r.call('change_setting', { setting: 'pulse', value: false })).toContain('主动：关');
    expect(getSetting(r.ledger, 'pulse')).toBe(false);
    expect((await r.changes()).changes.map(c => c.text)).toEqual(['主动：关']);
    expect(await r.call('undo_setting', {})).toBe('撤掉了：主动：关');
    expect(getSetting(r.ledger, 'pulse')).toBe(true);
  });

  it('沙盒开关在流水里说成「沙盒：开/关」', () => {
    expect(describeChange('workers.sandbox', 'false', 'true')).toBe('沙盒：开');
    expect(describeChange('workers.sandbox', 'true', 'false')).toBe('沙盒：关');
    expect(describeChange('workers.sandbox', null, 'true')).toBe('沙盒：开');
  });

  it('上限只许调紧', async () => {
    const r = rig();
    expect(await r.call('change_setting', { setting: 'day_limit', value: 3_000_000 })).toContain('每日上限已改为：300 万词元');
    expect(await r.call('change_setting', { setting: 'day_limit', value: 1_000_000 })).toContain('每日上限已改为：100 万词元');
    r.live.watchdog.budget.tokens = 500000;
    const n = (await r.changes()).changes.length;
    expect(await r.call('change_setting', { setting: 'day_limit', value: 2_000_000 })).toContain('自己在设置里改');
    expect(await r.call('change_setting', { setting: 'ticket_limit', value: 500000 })).toContain('自己在设置里改');
    expect(r.live.watchdog.budget.tokens).toBe(500000);
    expect((await r.changes()).changes).toHaveLength(n);
    expect(await r.call('change_setting', { setting: 'ticket_limit', value: 100000 })).toContain('每个任务上限已改为：10 万词元');
    expect(r.live.watchdog.budget.tokens).toBe(100000);
  });

  it('权限类的设置不在枚举里', async () => {
    const r = rig();
    for (const setting of ['rules', 'folders']) await expect(r.call('change_setting', { setting, value: 'x' })).rejects.toThrow('改不了');
    expect((await r.changes()).changes).toEqual([]);
  });

  it('undo_setting 撤最近一次，没有了就说没有', async () => {
    const r = rig(); const orig = r.config.agent.name;
    expect(await r.call('undo_setting', {})).toBe('没有可以撤的');
    await r.call('change_setting', { setting: 'name', value: '小元' });
    expect(await r.call('undo_setting', {})).toBe('撤掉了：名称已改为：小元');
    expect(r.config.agent.name).toBe(orig);
    expect(await r.call('undo_setting', {})).toBe('没有可以撤的');
  });

  it('0040 迁移：停在 0038 的账本升上来有 turn_id 列', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yuan-mig-'));
    const root = new URL('../migrations/', import.meta.url);
    const old = new Database(join(dir, 'ledger.db'));
    for (const f of readdirSync(root).filter(n => /^\d+.*\.sql$/.test(n) && Number.parseInt(n, 10) <= 38).sort()) old.exec(readFileSync(new URL(f, root), 'utf8'));
    old.pragma('user_version = 38'); old.close();
    const ledger = new Ledger(dir);
    expect((ledger.db.prepare('PRAGMA table_info(setting_changes)').all() as { name: string }[]).map(c => c.name)).toContain('turn_id');
    ledger.close();
  });
});
