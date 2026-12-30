import { afterAll, beforeAll, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { mount } from '../intro-harness.ts';
import { chatReducer, initialState, type Action, type ChatState } from '../../src/chat-state.ts';
import { readOutbox, useKept } from '../../src/kept.ts';
import { everyOne, product } from '../../../core/test/prop/kit.ts';
import { fakeStorage } from './fake-storage.ts';

beforeAll(() => { vi.stubGlobal('localStorage', fakeStorage()); });
afterAll(() => { vi.unstubAllGlobals(); });

/** 一个看板窗口：开机读盘，发件列表一变就照真的 useKept 记。 */
function openWindow() {
  let state: ChatState = { ...initialState, outbox: readOutbox() };
  const Probe = ({ outbox }: { outbox: ChatState['outbox'] }) => { useKept(outbox, () => {}); return null; };
  const host = mount(Probe, { outbox: state.outbox });
  return { act(action: Action) { state = chatReducer(state, action); host.setProps({ outbox: state.outbox }); } };
}

function clearSent() {
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) as string);
  for (const key of keys) if (key.startsWith('yuan.sent:')) localStorage.removeItem(key);
}

type Op = 'A发失败' | 'B发失败' | 'A发成功' | 'B发成功' | 'A刷新' | 'B刷新';
/** 按顺序做一遍，回没被 core 收下却不在盘上的话。 */
function lost(ops: readonly Op[]): string[] {
  clearSent();
  const open = { A: openWindow(), B: openWindow() };
  const unsent: string[] = []; let gone: string[] = [];
  ops.forEach((op, n) => {
    const who = op[0] as 'A' | 'B'; const id = `m${n}`;
    if (op.endsWith('刷新')) open[who] = openWindow();
    else {
      open[who].act({ type: 'sendStart', localId: id, text: id });
      if (op.endsWith('发失败')) { open[who].act({ type: 'sendFail', localId: id, state: 'unconfirmed' }); unsent.push(id); }
      else open[who].act({ type: 'sendOk', localId: id, eventId: `e${id}` });
    }
    const kept = new Set(readOutbox().map((m) => m.localId));
    gone = [...new Set([...gone, ...unsent.filter((m) => !kept.has(m))])];
  });
  return gone;
}

function sequences<const T extends readonly Op[]>(alphabet: T, max: number): Op[][] {
  return Array.from({ length: max }, (_, i) => [...product(...Array(i + 1).fill(alphabet) as T[])] as unknown as Op[][]).flat();
}

it('只开一个窗口时，没收下的话一直在盘上', () => {
  expect(everyOne(sequences(['A发失败', 'A发成功', 'A刷新'], 4), (ops) => expect(lost(ops)).toEqual([]))).toBe(120);
});

it('两个窗口一起开着，没收下的话不会从盘上消失', () => {
  everyOne(sequences(['A发失败', 'B发成功', 'A刷新', 'B刷新'], 4), (ops) => expect(lost(ops)).toEqual([]));
});

it('升级前整份存着的没发成的话还在，先后不变，撤掉一条不会又冒回来', () => {
  clearSent();
  localStorage.setItem('yuan.outbox', JSON.stringify([
    { localId: 'z-first', text: '先发的', state: 'unconfirmed' },
    { localId: 'a-second', text: '后发的', state: 'sending', fileNames: ['单子.pdf'] },
  ]));
  expect(readOutbox()).toEqual([
    { localId: 'z-first', text: '先发的', state: 'unconfirmed' },
    { localId: 'a-second', text: '后发的', state: 'unconfirmed', missing: ['单子.pdf'] },
  ]);
  openWindow().act({ type: 'discard', localId: 'z-first' });
  expect(readOutbox().map(m => m.text)).toEqual(['后发的']);
});
