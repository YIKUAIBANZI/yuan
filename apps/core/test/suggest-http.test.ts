import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, expect, it } from 'vitest';
import type { CoreEvent, SuggestionsResponse } from '@yuan/shared';
import { mountSuggestions } from '../src/http/suggestions.ts';
import { Ledger } from '../src/ledger/db.ts';
import { liveSuggestions, replaceSuggestions } from '../src/suggest/store.ts';

const opened: Ledger[] = [];
afterEach(() => { for (const l of opened.splice(0)) l.close(); });

function setup() {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-suggest-http-')));
  opened.push(ledger);
  const events: CoreEvent[] = [];
  const app = new Hono();
  mountSuggestions(app, { ledger, emit: (e) => events.push(e) });
  const call = (method: string, path: string) => app.request(path, { method, headers: { 'Content-Type': 'application/json' } });
  const list = async () => ((await (await call('GET', '/api/suggestions')).json()) as SuggestionsResponse).suggestions;
  const seed = (...titles: string[]) => { replaceSuggestions(ledger, titles.map((t) => ({ title: t, why: '理由', ask: `帮我${t}` })), new Date()); return liveSuggestions(ledger); };
  return { ledger, events, call, list, seed };
}

it('GET 只给 live 的，按元排的先后；被换掉的和点过的不给', async () => {
  const { call, list, seed } = setup();
  seed('旧的');
  const [a, b, c] = seed('甲', '乙', '丙');
  expect((await list()).map((s) => s.title)).toEqual(['甲', '乙', '丙']);
  expect(await list()).toEqual([a, b, c]);
  await call('POST', `/api/suggestions/${(b as { id: string }).id}/drop`);
  expect((await list()).map((s) => s.title)).toEqual(['甲', '丙']);
});

it('take / drop：回 ok，这条从列表消失，推一次 suggestions.updated，带剩下的整组', async () => {
  const { call, list, seed, events } = setup();
  const [a, b, c] = seed('甲', '乙', '丙');
  for (const [s, action] of [[a, 'take'], [b, 'drop']] as const) {
    const r = await call('POST', `/api/suggestions/${(s as { id: string }).id}/${action}`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
  }
  expect(await list()).toEqual([c]);
  expect(events).toHaveLength(2);
  expect(events.at(-1)).toEqual({ type: 'suggestions.updated', data: { suggestions: [c] } });
});

it('take / drop 记下去的状态：take 是 taken，drop 是 dropped', async () => {
  const { ledger, call, seed } = setup();
  const [a, b] = seed('甲', '乙');
  await call('POST', `/api/suggestions/${(a as { id: string }).id}/take`);
  await call('POST', `/api/suggestions/${(b as { id: string }).id}/drop`);
  expect(ledger.db.prepare('SELECT title,status FROM suggestions ORDER BY position').all()).toEqual([{ title: '甲', status: 'taken' }, { title: '乙', status: 'dropped' }]);
});

it('同一条再点、不存在的 id：404 没有这条，不推事件', async () => {
  const { call, seed, events } = setup();
  const [a, b] = seed('甲', '乙');
  await call('POST', `/api/suggestions/${(a as { id: string }).id}/take`);
  await call('POST', `/api/suggestions/${(b as { id: string }).id}/drop`);
  events.length = 0;
  for (const [id, action] of [[(a as { id: string }).id, 'take'], [(a as { id: string }).id, 'drop'], [(b as { id: string }).id, 'take'], ['sg-nope', 'take'], ['sg-nope', 'drop']] as const) {
    const r = await call('POST', `/api/suggestions/${id}/${action}`);
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: '没有这条' });
  }
  expect(events).toEqual([]);
});
