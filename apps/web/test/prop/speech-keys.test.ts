import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import type { SpeechCommand } from '@yuan/shared';
import { forAll, product } from '../../../core/test/prop/kit.ts';
import { side, tick, world } from './board-kit.ts';

afterEach(() => vi.unstubAllGlobals());

async function booth(convs = [] as ReturnType<typeof side>[]) {
  const commands: SpeechCommand[] = [];
  const { core, open } = world({ convs }, { webkit: { messageHandlers: { yuanSpeech: { postMessage: (c: SpeechCommand) => { commands.push(c); return Promise.resolve(null); } } } } });
  const board = await open();
  const session = () => [...commands].reverse().find(c => c.op === 'start')?.sessionId;
  const engine = async (type: string, text?: string, id = session()) => { board.dispatch(new CustomEvent('yuan:speech', { detail: { sessionId: id, type, text, reason: 'stopped', message: '坏了' } })); await tick(board); };
  const press = async (key: string, shiftKey = false) => {
    board.composer().onKeyDown({ key, shiftKey, keyCode: 0, nativeEvent: { isComposing: false }, preventDefault() {}, currentTarget: { selectionStart: 0, selectionEnd: 0 } } as never);
    await tick(board);
  };
  const sent = () => core.calls.filter(c => c.path === '/api/messages').map(c => (JSON.parse(c.body) as { text: string }).text);
  return { board, commands, engine, press, sent, session };
}

const states = ['starting', 'listening', 'finishing'] as const;
const keys = ['Escape', 'Enter', 'ShiftEnter'] as const;
const results = ['words', 'silence', 'error'] as const;

it('听写中按 Esc 作废且什么都不发，按回车等字落进草稿后只发一次', async () => {
  let n = 0; let sends = 0; let voids = 0;
  for (const [state, key, result, twice] of product(states, keys, results, [false, true])) {
    // 框里原来有没有字两样轮着来。
    const draft = n++ % 2 === 0 ? '打的字' : '';
    const why = `${state} ${key} ${result} ${twice} ${draft}`;
    const { board, engine, press, sent } = await booth();
    board.composer().onDraft(draft); await tick(board);
    board.composer().onMic(); await tick(board);
    if (state !== 'starting') await engine('ready');
    if (state === 'finishing') { board.composer().onMic(); await tick(board); }
    for (let i = 0; i < (twice ? 2 : 1); i++) await press(key === 'ShiftEnter' ? 'Enter' : key, key === 'ShiftEnter');
    expect(sent(), why).toEqual([]);
    if (result === 'words') await engine('final', '说的话');
    if (result === 'error') await engine('error'); else await engine('end');
    const spoke = result === 'words' && key !== 'Escape';
    const fires = spoke && key === 'Enter' && state !== 'starting';
    if (fires) { sends++; expect(sent().length, why).toBe(1); expect(sent()[0], why).toContain('说的话'); expect(sent()[0], why).toContain(draft); expect(board.composer().draft, why).toBe(''); }
    else {
      expect(sent(), why).toEqual([]);
      if (key === 'Escape') { voids++; expect(board.composer().draft, why).toBe(draft); }
    }
    board.unmount();
  }
  expect(n).toBe(54);
  expect(sends).toBeGreaterThan(2);
  expect(voids).toBe(18);
});

it('录音中随意点对话，只有换到别的对话才停听写，迟到的字只进原对话', async () => {
  let stayed = 0; let left = 0; let run = 0;
  await forAll((d) => d.list(() => d.pick([0, 0, 1, 2]), 1, 5), async (clicks) => {
    run++;
    const ids = ['main', `v${run}a`, `v${run}b`];
    const { board, commands, engine, session } = await booth(ids.slice(1).map(id => side(id, { title: 't' })));
    board.composer().onMic(); await tick(board);
    const id = session();
    await engine('ready');
    let at = 0; let cancelled = false;
    for (const to of clicks) {
      board.sidebar().onOpen(ids[to] as string); await tick(board);
      if (to !== at) { if (!cancelled) left++; cancelled = true; } else if (!cancelled) stayed++;
      at = to;
      expect(commands.filter(c => c.op === 'cancel').length).toBe(cancelled ? 1 : 0);
    }
    await engine('final', '迟到的话', id); await engine('end', undefined, id);
    for (const [i, conv] of ids.entries()) {
      board.sidebar().onOpen(conv); await tick(board);
      expect(board.composer().draft).toBe(i === 0 && !cancelled ? '迟到的话' : '');
      board.composer().onDraft(''); await tick(board);
    }
    board.unmount();
  }, { runs: 30 });
  expect(stayed).toBeGreaterThan(10);
  expect(left).toBeGreaterThan(10);
});
