import { afterEach, beforeAll, expect, it, test, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import type { MessagesResponse } from '@yuan/shared';
import { renderHook } from '../intro-harness.ts';
import { useChat, useChatLog } from '../../src/board/use-chat.ts';
import { everyOne } from '../../../core/test/prop/kit.ts';
import { fakeStorage } from './fake-storage.ts';

beforeAll(() => {
  vi.stubGlobal('localStorage', fakeStorage());
  vi.stubGlobal('document', { getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
  vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
});
const disposers: (() => void)[] = [];
afterEach(() => { disposers.splice(0).forEach((d) => d()); });

/** 假 core：1..total 条消息；回应按发请求那一刻的账算好，什么时候送到由测试定。 */
function rig(total: number) {
  const core = { total, fail: false };
  const waiting: { path: string; deliver: () => void }[] = [];
  const answer = (path: string): MessagesResponse => {
    const q = new URL(path, 'http://x').searchParams;
    const all = Array.from({ length: core.total }, (_, i) => i + 1);
    let seqs: number[];
    if (q.has('before')) seqs = all.filter((n) => n < Number(q.get('before'))).slice(-50);
    else if (q.has('after')) seqs = all.filter((n) => n > Number(q.get('after'))).slice(0, Number(q.get('limit') ?? 50));
    else if (q.has('around')) { const at = Number(q.get('around')?.slice(1)); seqs = all.filter((n) => n >= at - 10 && n < at + 10); }
    else seqs = all.slice(-20);
    const messages = seqs.map((n) => ({ type: n % 2 ? 'user_message' : 'assistant_message', event_id: `e${n}`, actor: n % 2 ? 'banz' : 'yuan', text: `${n}`, device_seq: n }));
    return { messages, notes: {}, pending: [], sys: [], status: 'idle', older: (seqs[0] ?? 1) > 1, newer: (seqs.at(-1) ?? core.total) < core.total } as unknown as MessagesResponse;
  };
  const read = (path: string) => new Promise<Response>((resolve) => {
    const body = answer(path); const failed = core.fail;
    waiting.push({ path, deliver: () => resolve(new Response(failed ? '{}' : JSON.stringify(body), { status: failed ? 500 : 200 })) });
  });
  const host = renderHook(() => { const chat = useChat(read as never); const log = useChatLog(read as never, chat, []); return { chat, log }; });
  disposers.push(host.unmount);
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
  /** 送到第 i 个还没送的回应。 */
  const deliver = async (i = 0) => { waiting.splice(i, 1)[0]?.deliver(); await settle(); };
  const drain = async () => { await settle(); while (waiting.length) await deliver(); };
  const state = () => host.result.chat.state;
  const seqs = () => state().messages.map((m) => m.device_seq as number);
  return { core, waiting, deliver, drain, settle, state, seqs, chat: () => host.result.chat, log: () => host.result.log };
}
const holes = (seqs: number[]) => seqs.slice(1).filter((n, i) => n !== (seqs[i] as number) + 1).length;

/** 动作按任意顺序发生，回应按任意顺序送到：走遍所有交错。 */
async function interleavings(start: () => Promise<ReturnType<typeof rig>>, actions: Record<string, (r: ReturnType<typeof rig>) => void>, check: (r: ReturnType<typeof rig>) => void) {
  const bad: string[][] = []; let paths = 0;
  const walk = async (done: string[]) => {
    const r = await start(); const used = new Set<string>();
    for (const step of done) {
      if (step.startsWith('到')) await r.deliver(Number(step.slice(1)));
      else { used.add(step); actions[step]?.(r); await r.settle(); }
    }
    const next = [...Object.keys(actions).filter((a) => !used.has(a)), ...r.waiting.map((_, i) => `到${i}`)];
    if (!next.length) {
      paths++;
      try { check(r); } catch { bad.push(done); }
      return;
    }
    for (const step of next) await walk([...done, step]);
  };
  await walk([]);
  return { paths, bad };
}

async function lookingBack() {
  const r = rig(100);
  void r.chat().io.refresh(); await r.drain();
  void r.log().showMessage('e20'); await r.drain();
  return r;
}

it('点了回到最新、中间没有别的读时，回到最新一段', async () => {
  const r = await lookingBack(); expect(r.state().live).toBe(false);
  void r.log().toLatest(); await r.drain();
  expect({ live: r.state().live, last: r.seqs().at(-1) }).toEqual({ live: true, last: 100 });
});

test.fails('点了回到最新之后，不管回应先后最终都停在最新一段', async () => {
  const got = await interleavings(lookingBack, {
    点最新: (r) => { void r.log().toLatest(); },
    一轮收尾: (r) => { void r.chat().io.catchUp(); },
  }, (r) => expect(r.state().live).toBe(true));
  expect(got.bad).toEqual([]);
});

async function atLatest() { const r = rig(100); void r.chat().io.refresh(); await r.drain(); return r; }
const contiguous = (r: ReturnType<typeof rig>) => { expect(holes(r.seqs())).toBe(0); expect(r.state().live).toBe(r.seqs().at(-1) === 100); };

it('往上翻页不掺别的动作时，列表一直是连续的', async () => {
  const got = await interleavings(atLatest, { 往上翻: (r) => { void r.log().loadPage('older'); } }, contiguous);
  expect(got).toEqual({ paths: 1, bad: [] });
});

test.fails('翻页和跳到引用怎么交错，列表都不出现看不见的洞', async () => {
  const got = await interleavings(atLatest, {
    往上翻: (r) => { void r.log().loadPage('older'); },
    跳到引用: (r) => { void r.log().showMessage('e10'); },
  }, contiguous);
  expect(got.paths).toBeGreaterThanOrEqual(4);
  expect(got.bad).toEqual([]);
});

async function afterOutage(gap: number) {
  const r = rig(20); void r.chat().io.refresh(); await r.drain();
  r.core.total += gap; r.core.fail = true; void r.chat().io.refresh(true); await r.drain();
  r.core.fail = false; void r.chat().io.catchUp(); await r.drain();
  return r;
}

it('重连时那次读失败，缺口不到两百条的下一轮收尾补齐', async () => {
  for (const gap of [0, 1, 20, 21, 198, 199]) {
    const r = await afterOutage(gap);
    expect({ gap, holes: holes(r.seqs()), last: r.seqs().at(-1) }).toEqual({ gap, holes: 0, last: 20 + gap });
  }
});

test.fails('重连时那次读失败，缺得再多列表也不把缺口两边当连续', async () => {
  const bad: number[] = [];
  const gaps = [0, 1, 20, 21, 200, 201, 202, 400];
  for (const gap of gaps) if (holes((await afterOutage(gap)).seqs())) bad.push(gap);
  expect(everyOne(gaps, () => {})).toBe(8);
  expect(bad).toEqual([]);
});
