import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
const doc = vi.hoisted(() => ({ Editor: () => null }));
vi.mock('../../src/later.tsx', async original => ({ ...await original<typeof import('../../src/later.tsx')>(), later: () => doc.Editor }));
import { useAutosave, type SaveResult, type SaveStatus } from '../../src/autosave.tsx';
import { DocPage } from '../../src/doc-page.tsx';
import { TextEditor } from '../../src/text-editor.tsx';
import { mount, nodes, renderHook, text } from '../intro-harness.ts';
import { forAll, type Draw } from '../../../core/test/prop/kit.ts';
import { deferred, json } from './board-kit.ts';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('window', { setTimeout: (f: () => void, ms: number) => setTimeout(f, ms), clearTimeout: (id: number) => clearTimeout(id), addEventListener() {}, removeEventListener() {} });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

it('怎么成功、失败、抛错，存完一次编辑器都还能发起下一次，状态是最后那次的结果', async () => {
  const seen = { ok: 0, failed: 0, conflict: 0, throw: 0 };
  await forAll((d) => d.list(() => d.pick(['ok', 'failed', 'conflict', 'throw'] as const), 1, 8), async (results) => {
    const pending: ((r: (typeof results)[number]) => void)[] = [];
    const save = () => { const d = deferred<SaveResult>(); pending.push(r => r === 'throw' ? d.reject(new TypeError('断网')) : d.resolve(r)); return d.promise; };
    const box = renderHook(() => useAutosave(save));
    for (const [i, result] of results.entries()) {
      box.result.change(`v${i}`); vi.advanceTimersByTime(800); await flush();
      expect(pending.length).toBe(i + 1);
      expect(box.result.status).toBe('saving');
      pending[i]?.(result); seen[result]++; await flush();
      expect(box.result.status).toBe(({ ok: 'saved', failed: 'failed', conflict: 'idle', throw: 'failed' } satisfies Record<string, SaveStatus>)[result]);
    }
    box.unmount();
    for (const left of pending) left('ok');
    await flush(); vi.clearAllTimers();
  });
  for (const count of Object.values(seen)) expect(count).toBeGreaterThan(100);
});

const ops = (d: Draw) => d.list(() => d.pick(['type', 'type', 'wait', 'wait', 'blur', 'ok', 'conflict', 'conflict', 'fail', 'disk'] as const), 4, 24);

it('选了用磁盘上的之后，旧草稿不再写出去、旧请求不再弹冲突，之后打的字照样存', async () => {
  let chosen = 0; let inFlight = 0; let queued = 0; let after = 0;
  await forAll(ops, async (steps) => {
    type Put = { content: string; answer: (kind: 'ok' | 'conflict' | 'fail') => void };
    const puts: Put[] = []; const waiting: Put[] = [];
    const read = (_path: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return Promise.resolve(json({ content: '原文', mtime_ms: 1 }));
      const { content } = JSON.parse(String(init.body)) as { content: string };
      const d = deferred<Response>();
      const put: Put = { content, answer: kind => d.resolve(kind === 'ok' ? json({ mtime_ms: 2 }) : kind === 'conflict' ? json({ disk: { content: '磁盘版', mtime_ms: 3 } }, 409) : json({}, 500)) };
      puts.push(put); waiting.push(put);
      return d.promise;
    };
    const page = mount(TextEditor as never, { name: 'SOUL.md', read, onBack() {} } as never, { opaque: [DocPage] });
    await flush();
    const editor = () => page.expanded(doc.Editor) as { value: string; rev: number; onChange: (t: string) => void; onBlur: () => void };
    const useDisk = () => nodes(page.tree).find(e => text(e) === '用磁盘上的' && e.type === 'button')?.props.onClick as (() => void) | undefined;
    let typed = 0; const stale = new Set<string>(); let pressed = false;
    for (const op of steps) {
      const click = useDisk();
      if (op === 'type') { editor().onChange(`稿${++typed}`); if (pressed) after++; }
      if (op === 'wait') vi.advanceTimersByTime(800);
      if (op === 'blur') editor().onBlur();
      if (op === 'ok' || op === 'conflict' || op === 'fail') waiting.shift()?.answer(op);
      if (op === 'disk' && click) {
        if (waiting.length) inFlight++;
        if (puts.at(-1)?.content !== `稿${typed}`) queued++;
        for (let i = 1; i <= typed; i++) stale.add(`稿${i}`);
        const before = puts.length;
        click(); await flush(); chosen++; pressed = true;
        expect(editor().value).toBe('磁盘版');
        const fresh = waiting.length > 0 ? `稿${++typed}` : null;
        if (fresh) { editor().onChange(fresh); vi.advanceTimersByTime(800); await flush(); }
        // 在路上的旧请求以任何结果回来，冲突提示都不该再出现。
        for (const old of waiting.splice(0)) old.answer('conflict');
        await flush(); vi.advanceTimersByTime(5000); await flush(); if (!fresh) { editor().onBlur(); await flush(); }
        expect(useDisk()).toBeUndefined();
        expect(puts.slice(before).map(p => p.content)).toEqual(fresh ? [fresh] : []);
        expect(editor().value).toBe(fresh ?? '磁盘版');
        waiting.shift()?.answer('ok');
      }
      await flush();
      for (const put of puts) if (waiting.includes(put)) expect(stale.has(put.content)).toBe(false);
    }
    page.unmount(); for (const left of waiting) left.answer('ok'); await flush(); vi.clearAllTimers();
  });
  expect(chosen).toBeGreaterThan(60);
  expect(inFlight).toBeGreaterThan(10);
  expect(queued).toBeGreaterThan(20);
  expect(after).toBeGreaterThan(30);
});
