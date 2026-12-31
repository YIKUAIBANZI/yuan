// 写请求、读请求、复制、切换谁先回来都行：界面只认自己该认的那个结果。
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, test, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import type { PlanView } from '@yuan/shared';
import { useBrain } from '../../src/brain.tsx';
import { useChatIO } from '../../src/chat-io.ts';
import { useConversations } from '../../src/conversations.ts';
import { useCopied } from '../../src/copied.ts';
import { FilePreview } from '../../src/file-preview.tsx';
import { ModelForm } from '../../src/model-form.tsx';
import { PlanPage } from '../../src/plan-page.tsx';
import { Segmented } from '../../src/segmented.tsx';
import { ScheduleDetail } from '../../src/schedules-pane.tsx';
import { SettingChanges, useSettingChanges } from '../../src/settings/changes.tsx';
import { AddRow } from '../../src/settings/parts.tsx';
import { SkillsSection } from '../../src/settings/skills.tsx';
import { useSettings } from '../../src/settings/use-settings.ts';
import { SkillCardView } from '../../src/skill-card.tsx';
import { ThreadBody } from '../../src/thread-body.tsx';
import { mount, nodes, renderHook, text, type El } from '../intro-harness.ts';
import { everyOne, forAll, product } from '../../../core/test/prop/kit.ts';
import { fakeStorage } from './fake-storage.ts';

const noop = () => {};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
beforeEach(() => {
  vi.stubGlobal('localStorage', fakeStorage());
  vi.stubGlobal('window', { setTimeout: (f: () => void, ms: number) => setTimeout(f, ms), clearTimeout: (t: number) => clearTimeout(t), setInterval: () => 0, clearInterval: noop, addEventListener: noop, removeEventListener: noop });
  vi.stubGlobal('document', { addEventListener: noop, removeEventListener: noop, getSelection: () => null });
  vi.stubGlobal('requestAnimationFrame', () => 0);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('登录：浏览器给不给空标签、core 回什么，成功时授权页恰好打开一次，别的情况不留空标签', async () => {
  const domain = [...product([true, false], ['url', 'pending', 'ok', 'refused', 'cut'] as const, [undefined, 'oauth'])];
  for (const [givesTab, reply, method] of domain) {
    const tabs: { closed: boolean; went: string | null }[] = []; const direct: string[] = [];
    window.open = ((url: string) => {
      if (url !== '') { direct.push(url); return null; }
      if (!givesTab) return null;
      const tab = { closed: false, went: null as string | null }; tabs.push(tab);
      return { close: () => { tab.closed = true; }, location: { set href(v: string) { tab.went = v; } } };
    }) as typeof window.open;
    const read = async (path: string) => {
      if (!path.endsWith('/login')) return json({}, 500);
      if (reply === 'cut') throw new TypeError('offline');
      return reply === 'refused' ? json({ error: '不行' }, 409) : json(reply === 'url' ? { url: 'https://auth.example/x' } : reply === 'pending' ? { pending: true } : {});
    };
    await renderHook(() => useBrain(read)).result.login('codex' as never, method);
    const gone = [...direct, ...tabs.filter(t => t.went && !t.closed).map(t => t.went as string)];
    expect(gone, `${givesTab} ${reply} ${method}`).toEqual(reply === 'url' ? ['https://auth.example/x'] : []);
    expect(tabs.filter(t => !t.went && !t.closed), `${givesTab} ${reply} ${method}`).toEqual([]);
  }
  expect(domain).toHaveLength(20);
});

type Row = { id: string; kind: 'agent'; pinned: boolean; position: number; title: string; parent: null; last: null };
it('对话列表：和写请求重叠的读结果不盖本地，全部落定后和 core 一样', async () => {
  let overlapped = 0; let refused = 0;
  await forAll((d) => d.list(() => ({ op: d.pick(['patch', 'read', 'serve', 'deliver', 'deliver'] as const), at: d.int(0, 7), ok: d.int(0, 3) > 0 }), 4, 26), async (ops) => {
    let server: Row[] = ['a', 'b', 'c'].map((id, position) => ({ id, kind: 'agent', pinned: false, position, title: id, parent: null, last: null }));
    type Job = { served: boolean; run: () => void; done: () => void; write: boolean; dirty: boolean };
    const jobs: Job[] = [];
    let writes = 0;
    const read = (path: string, init?: RequestInit) => new Promise<Response>(resolve => {
      const write = init?.method === 'PATCH';
      let response: Response;
      if (write) { writes++; for (const j of jobs) j.dirty = true; }
      const job: Job = { served: false, write, dirty: writes > 0, run: () => {
        job.served = true;
        if (!write) { response = json({ conversations: structuredClone(server), agents: [] }); return; }
        const id = path.split('/').at(-1) as string;
        const patch = JSON.parse(init.body as string) as Partial<Row> & { ok?: boolean };
        if (patch.title?.endsWith('!')) { refused++; response = json({ error: '不收' }, 409); }
        else { server = server.map(r => r.id === id ? { ...r, ...patch } : r); response = json({}); }
      }, done: () => { if (write) writes--; resolve(response); } };
      jobs.push(job);
    });
    const box = renderHook(() => useConversations(read as never));
    const serve = (j: Job) => { if (!j.served) j.run(); };
    const deliver = async (j: Job) => {
      serve(j); jobs.splice(jobs.indexOf(j), 1);
      const before = box.result.list;
      j.done(); await flush();
      if (!j.write && j.dirty) { overlapped++; expect(box.result.list).toBe(before); }
    };
    void box.result.refresh(); await deliver(jobs[0] as Job);
    let n = 0;
    for (const { op, at, ok } of ops) {
      if (op === 'patch') { n++; void box.result.patch(['a', 'b', 'c'][at % 3] as string, ok ? { title: `名${n}` } : { title: `名${n}!` }).catch(noop); await flush(); }
      else if (op === 'read') void box.result.refresh();
      else if (jobs.length) { const j = jobs[at % jobs.length] as Job; if (op === 'serve') serve(j); else await deliver(j); }
    }
    while (jobs.length) await deliver(jobs[0] as Job);
    expect(box.result.list.map(r => [r.id, r.title])).toEqual(server.map(r => [r.id, r.title]));
    box.unmount();
  }, { runs: 150 });
  expect(overlapped).toBeGreaterThan(80);
  expect(refused).toBeGreaterThan(40);
});

it('复制：只有真写进剪贴板才亮，从最后一次成功起亮满 1.5 秒', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  let lit = 0; let failed = 0;
  await forAll((d) => d.list(() => ({ ok: d.bool(), copy: d.bool(), wait: d.pick([0, 1, 700, 1499, 1500, 2000]) }), 1, 12), async (ops) => {
    let next = true;
    vi.stubGlobal('navigator', { clipboard: { writeText: () => next ? Promise.resolve() : Promise.reject(new Error('denied')).catch(() => new Promise<void>(noop)) } });
    const box = renderHook(() => useCopied());
    let now = 0; let last = -Infinity;
    const tick = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); void box.result; };
    for (const { ok, copy, wait } of ops) {
      if (copy) { next = ok; box.result[1]('x'); await tick(); if (ok) last = now; else failed++; }
      vi.advanceTimersByTime(wait); now += wait; await tick();
      const expected = now - last < 1500;
      if (expected) lit++;
      expect(box.result[0]).toBe(expected);
    }
    box.unmount(); vi.clearAllTimers();
  });
  expect(lit).toBeGreaterThan(200);
  expect(failed).toBeGreaterThan(200);
});

it('分段控件：任何选项和选中值都恰有一格接 Tab', () => {
  const keys = ['a', 'b', 'c', 'd'];
  const domain = [...product([1, 2, 3, 4], [null, 'a', 'b', 'c', 'd', 'z', ''], ['group', 'nav'] as const, [false, true])].map(([n, value, as, iconOnly]) => ({ options: keys.slice(0, n).map(k => [k, k] as const), value, as, iconOnly }));
  expect(everyOne(domain, (p) => {
    const out = renderToStaticMarkup(createElement(Segmented<string>, { ...p, label: '分段', onChange: noop, ...(p.iconOnly && { icons: { a: 'plus', b: 'plus', c: 'plus', d: 'plus' } }) }));
    expect([...out.matchAll(/tabindex="0"/gi)]).toHaveLength(1);
    expect([...out.matchAll(/tabindex="-1"/gi)]).toHaveLength(p.options.length - 1);
  })).toBe(112);
});

const statuses = [400, 401, 403, 404, 409, 413, 500, 503];
const all = (tree: ReactNode) => nodes(tree);
const press = async (el: El) => { (el.props.onClick as () => void)(); await flush(); };

it('删模型、停回复、设置页写入被拒：不当成功，并说出 core 给的原因', async () => {
  let n = 0;
  for (const status of statuses) {
    const why = `拒了${status}`;
    const back = vi.fn();
    const ui = mount((p: object) => ModelForm(p as never), {
      id: 'api-1', onBack: back, onSaved: noop, brain: { removeModel: async () => why, saveModel: async () => why },
      data: { brains: [{ id: 'api-1', label: 'm', models: [], custom: { api: 'openai', url: 'https://x', full_url: false, model: 'm', label: 'm', max_tokens: 1 } }], formats: [], presets: [], max_tokens: 1 },
    });
    await press(all(ui.tree).find(e => e.type === 'button' && String(e.props.className).includes('form-remove')) as El);
    await press(all(ui.tree).find(e => e.type === 'button' && String(e.props.className).includes('link-danger')) as El);
    expect(back).not.toHaveBeenCalled();
    expect(text(ui.tree)).toContain(why);

    const warn = vi.fn(); const dispatch = vi.fn();
    const stopRead = async (path: string) => path === '/api/agent/stop' ? json({ error: why }, status) : json({ messages: [] });
    const io = renderHook(() => useChatIO({ read: stopRead, dispatch, known: { current: null }, arrived: { current: new Set() }, conv: 'main', warn }));
    io.result.stop(); await flush();
    expect(warn).toHaveBeenCalledWith(why);

    const read = async (_p: string, init?: RequestInit) => init?.method ? json({ error: why }, status) : json({ v: 1 });
    const settings = renderHook(() => useSettings<{ v: number }>(read, '/api/x', 0));
    await flush();
    expect(await settings.result.send('/api/x', 'PUT', {})).toBe(why);
    expect(settings.result.data).toEqual({ v: 1 });
    n++;
  }
  expect(n).toBe(statuses.length);
});

const skills = { live: [{ name: 'own', description: 'd', builtin: false, used: 0 }], pending: [{ name: 'new', description: 'd', body: 'b', reasons: [] }], proposals: [{ learned_id: 7, kind: 'archive', name: 'old', line: 'l' }], cards: [] };
async function decideSkill(status: number, label: string) {
  const changed = vi.fn(); let reads = 0;
  const read = async (path: string, init?: RequestInit) => {
    if (init?.method === 'POST') return json({ error: '技能被拒原因' }, status);
    if (path === '/api/skills') { reads++; return json(skills); }
    return json(path.startsWith('/api/versions') ? { versions: [] } : { text: '正文' });
  };
  const ui = mount((p: object) => SkillsSection(p as never), { ctx: { read, stamp: 0, onProfileChanged: changed } });
  await ui.settle();
  const by = (test: (e: El) => boolean) => all(ui.tree).find(e => e.type === 'button' && test(e)) as El;
  if (label === '确认归档') {
    await press(by(e => e.props.className === 'skill-main' && text(e).includes('own')));
    await ui.settle();
    await press(by(e => String(e.props.className) === 'link-btn link-danger' && text(e) === '归档'));
    await press(by(e => String(e.props.className) === 'link-btn link-danger' && text(e) === '归档'));
  } else await press(by(e => String(e.props.className).startsWith('btn') && text(e) === label));
  await ui.settle();
  return { changed, reads, shown: text(ui.tree) };
}

it('技能启用、忽略、归档、元提议的改动被拒：列表不动，也不报资料变了', async () => {
  let n = 0;
  for (const status of statuses) for (const label of ['启用', '忽略', '确认归档', '保留', '归档']) {
    const got = await decideSkill(status, label);
    expect(got.changed, label).not.toHaveBeenCalled();
    expect(got.reads, label).toBe(1);
    expect(got.shown).toContain('new');
    if (label === '保留' || label === '归档') expect(got.shown, label).toContain('技能被拒原因');
    n++;
  }
  expect(n).toBe(40);
});

test('技能的启用、忽略、归档被拒也说出原因', async () => {
  for (const label of ['启用', '忽略', '确认归档']) {
    const got = await decideSkill(409, label);
    expect(got.shown, label).toContain('技能被拒原因');
  }
});

it('存技能的卡、定时的立即运行和删除断在半路：说没有收到确认，按钮还能再点', async () => {
  const cut = async (_path: string, init?: RequestInit) => { if (init?.method) throw new TypeError('Failed to fetch'); return json({}); };
  const card = mount((p: object) => SkillCardView(p as never), { card: { id: 'c', name: '甲', description: 'd', body: 'b', from: '链接' }, state: 'open', read: cut, onSettled: noop });
  const enable = () => all(card.tree).find(e => e.type === 'button' && text(e) === '启用') as El;
  await press(enable()); await card.settle();
  expect(text(card.tree)).toContain('没有收到确认'); expect(enable().props.disabled).toBe(false);

  const schedule = { id: 's', name: '早报', prompt: 'p', enabled: true, runs: [], cron: '0 8 * * *', next_at: null };
  const page = mount((p: object) => ScheduleDetail(p as never), { schedule, bot: null, read: cut, timezone: 'Asia/Shanghai', merge: noop, onDeleted: noop, onBack: noop, onJump: noop, onSay: noop }, { opaque: [ThreadBody] });
  const button = (label: string) => all(page.tree).find(e => e.type === 'button' && text(e) === label) as El;
  await press(button('立即运行')); await page.settle();
  expect(button('立即运行').props.disabled).toBe(false);
  await press(button('删除')); await press(button('删除')); await page.settle();
  expect(text(page.tree)).toContain('没有收到确认');
});

it('加一行：没加上且期间没改字就还是原文，改过就留新打的，加上了才收起', async () => {
  let failed = 0; let typed = 0;
  await forAll((d) => d.list(() => ({ draft: d.pick(['甲站', 'b.com', '删除前问我']), during: d.list(() => d.pick(['x', '另一句']), 0, 2), ok: d.int(0, 3) === 0 }), 1, 5), async (rounds) => {
    let answer!: (why: string | null) => void;
    const ui = mount((p: object) => AddRow(p as never), { label: '添加', hint: '', onAdd: () => new Promise<string | null>(r => { answer = r; }) });
    const input = () => all(ui.tree).find(e => e.type === 'input') as El;
    const type = (value: string) => { (input().props.onChange as (e: unknown) => void)({ target: { value } }); };
    for (const { draft, during, ok } of rounds) {
      if (!input()) await press(all(ui.tree).find(e => e.type === 'button') as El);
      type(draft);
      (all(ui.tree).find(e => e.type === 'form')?.props.onSubmit as (e: unknown) => void)({ preventDefault: noop });
      await flush();
      for (const value of during) type(value);
      answer(ok ? null : '没加上'); await flush();
      if (ok) { expect(input()).toBeUndefined(); continue; }
      expect(input().props.value).toBe(during.at(-1) ?? draft);
      failed++; if (during.length) typed++;
    }
  }, { runs: 100 });
  expect(failed).toBeGreaterThan(100);
  expect(typed).toBeGreaterThan(50);
});

it('换着看文件、回应乱序时，页头和正文都是当前这一份的', async () => {
  let late = 0;
  await forAll((d) => d.list(() => ({ switchTo: d.int(0, 3), answer: d.list(() => d.int(0, 9), 0, 3) }), 2, 8), async (ops) => {
    const waiting: { id: string; go: () => void }[] = [];
    const read = (path: string) => new Promise<Response>(resolve => {
      const id = /f\d/.exec(path)?.[0] as string;
      waiting.push({ id, go: () => resolve(path.endsWith('/raw') ? new Response(`正文${id}`) : json({ id, name: `${id}.txt`, size: 1, exists: true, archived_at: '' })) });
    });
    const ui = mount((p: object) => FilePreview(p as never), { id: 'f0', read, open: true, onBack: noop, onSay: noop, quotes: [], onQuotes: noop });
    let current = 'f0';
    const answer = async (at: number) => { if (!waiting.length) return; const [w] = waiting.splice(at % waiting.length, 1); if (w?.id !== current) late++; w?.go(); await ui.settle(); };
    const check = () => {
      const shown = text(ui.tree);
      for (const other of ['f0', 'f1', 'f2', 'f3']) if (other !== current) expect(shown).not.toContain(other);
    };
    for (const op of ops) {
      current = `f${op.switchTo}`; ui.setProps({ id: current }); await ui.settle(); check();
      for (const at of op.answer) { await answer(at); check(); }
    }
    while (waiting.length) { await answer(waiting.length - 1); check(); }
    expect(text(ui.tree)).toContain(`正文${current}`);
    ui.unmount();
  }, { runs: 20 });
  expect(late).toBeGreaterThan(15);
});

it('清单开着时哪一步换了状态或交了新路径就重取产出，没变就不重取', async () => {
  const words = ['pending', 'running', 'judging', 'passed', 'stopped', 'dropped'] as const;
  let changed = 0; let same = 0;
  await forAll((d) => d.list(() => ({ step: d.int(0, 2), status: d.pick(words), path: d.pick([null, null, '/a.md', '/b.md']), ticket: d.bool(), rename: d.bool() }), 1, 8), async (ops) => {
    let version = 0;
    const read = vi.fn(async () => json({ files: [{ id: `v${version}`, ticket_id: 'tk0', name: `第${version}版`, path: '/a.md' }] }));
    const steps: PlanView['steps'] = [0, 1, 2].map(i => ({ key: `k${i}`, title: `步${i}`, expect: '', worker: 'codex', model: null, effort: null, after: [], status: 'pending', ticket_id: i === 0 ? 'tk0' : null, redo_of: null, note: null }));
    const plan = (): PlanView => ({ id: 'p', turn_id: 't', title: '清单', status: 'active', stop_reason: null, rev: 1, revisions: [], steps: structuredClone(steps) });
    const wanted = () => JSON.stringify(steps.map(s => [s.status, s.ticket_id, s.hand?.outputs.map(o => o.path) ?? []]));
    const ui = mount((p: object) => PlanPage(p as never), { plan: plan(), name: '元', read, onBack: noop, onTask: noop, onFile: noop, onSay: noop, workerLabel: (x: string) => x }, { opaque: [ThreadBody] });
    await ui.settle();
    for (const op of ops) {
      const before = wanted(); const calls = read.mock.calls.length;
      const step = steps[op.step] as PlanView['steps'][number];
      if (op.rename) step.title += '改';
      else { step.status = op.status; if (op.path) step.hand = { outputs: [{ path: op.path }] } as never; if (op.ticket) step.ticket_id ??= `tk${op.step}`; }
      const moved = wanted() !== before;
      if (moved) { version++; changed++; } else same++;
      ui.setProps({ plan: plan() }); await ui.settle();
      expect(read.mock.calls.length - calls).toBe(moved ? 1 : 0);
      expect(text(ui.tree)).toContain(`第${version}版`);
    }
    ui.unmount();
  }, { runs: 30 });
  expect(changed).toBeGreaterThan(40);
  expect(same).toBeGreaterThan(20);
});

it('撤销元改的设置没成：原因写在那一行，按钮还在', async () => {
  const changes = [{ id: 1, turn_id: 't', text: '主动关了', undone: false }, { id: 2, turn_id: 't', text: '换了模型', undone: false }];
  const read = async (_path: string, init?: RequestInit) => init?.method ? json({ error: '这项后来又改过' }, 409) : json({ changes });
  const hook = renderHook(() => useSettingChanges(read, 0)); await flush();
  const row = mount((p: object) => SettingChanges(p as never), { changes, onUndo: hook.result.undo });
  const undo = () => all(row.tree).filter(e => e.type === 'button' && text(e) === '撤销');
  await press(undo()[1] as El); await row.settle();
  expect(undo()).toHaveLength(2);
  expect(text(row.tree)).toMatch(/换了模型撤销这项后来又改过$/);
});
