import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('./intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { MAIN_CONV } from '@yuan/shared';
import { useAutosave } from '../src/autosave.tsx';
import { useBrain } from '../src/brain.tsx';
import { channelAction } from '../src/settings/channel-page.tsx';
import { useChatIO } from '../src/chat-io.ts';
import { UNCONFIRMED, useSettings } from '../src/settings/use-settings.ts';
import { renderHook } from './intro-harness.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const cut = () => Promise.reject(new TypeError('Failed to fetch'));
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
beforeEach(() => {
  vi.stubGlobal('window', { setTimeout: vi.fn(() => 0), clearTimeout: vi.fn() });
});

it('自动保存：存的时候断网抛错，显示没保存上，再存一次仍能存', async () => {
  const save = vi.fn<(text: string) => Promise<'ok' | 'failed' | 'conflict'>>()
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce('ok');
  const box = renderHook(() => useAutosave(save));
  box.result.retry('第一版');
  await flush();
  expect(box.result.status).toBe('failed');
  box.result.retry('第二版');
  await flush();
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith('第二版');
  expect(box.result.status).toBe('saved');
});

it('设置页写请求断网：回「没收到确认」而不是抛出来', async () => {
  const read = vi.fn(cut);
  const settings = renderHook(() => useSettings(read, '/api/x', 0));
  await expect(settings.result.send('/api/x', 'PUT', { a: 1 })).resolves.toBe(UNCONFIRMED);
});

it('设置页重新读取：先发出的旧读晚到，不盖后发出的新读', async () => {
  let release!: (r: Response) => void;
  const read = vi.fn<(path: string) => Promise<Response>>()
    .mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve; }))
    .mockResolvedValueOnce(json({ v: 'new' }));
  // 挂上时读的那次还没回来，又读一次。
  const settings = renderHook(() => useSettings<{ v: string }>(read, '/api/x', 0));
  settings.result.reload();
  await flush();
  expect(settings.result.data).toEqual({ v: 'new' });
  release(json({ v: 'old' }));
  await flush();
  expect(settings.result.data).toEqual({ v: 'new' });
});

it('模型：删除被拒回 core 的那句话，成功回 null', async () => {
  const brain = { brains: [], order: [] };
  const read = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(json({ error: '这家还在用' }, 409))
    .mockResolvedValueOnce(json(brain));
  const { removeModel } = renderHook(() => useBrain(read)).result;
  expect(await removeModel('m1' as never)).toBe('这家还在用');
  expect(await removeModel('m1' as never)).toBeNull();
});

it('模型：写请求断网，删除、保存都回「没收到确认」', async () => {
  const read = vi.fn(cut);
  const { removeModel, saveModel } = renderHook(() => useBrain(read)).result;
  expect(await removeModel('m1' as never)).toBe(UNCONFIRMED);
  expect(await saveModel(null, {} as never)).toBe(UNCONFIRMED);
});

it('模型：切大脑顺序断线或被拒时回滚乐观状态并记录错误', async () => {
  const initial = {
    brains: [
      { id: 'claude', kind: 'cli', label: 'Claude Code', models: [], pick: { model: 'opus', effort: 'high' } },
      { id: 'codex', kind: 'cli', label: 'Codex', models: [], pick: { model: 'gpt', effort: 'high' } },
    ],
    order: ['claude', 'codex'],
    chain: ['claude', 'codex'],
    switches: [], permits: [], found: [], checked_at: '',
    background: { intent: null, intent_url: '', consolidate: { value: 'claude', options: [], pick: null }, notice: { custom: false, value: 'claude', options: [], pick: null } },
    formats: [], presets: [], max_tokens: 8000,
  };
  let mode: 'init' | 'cut' | 'reject' | 'ok' = 'init';
  const read = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>((path) => {
    if (path === '/api/brain') return Promise.resolve(json(initial));
    if (mode === 'cut') return cut();
    if (mode === 'reject') return Promise.resolve(json({ error: '参数无效' }, 400));
    return Promise.resolve(json({ ...initial, chain: ['codex', 'claude'] }));
  });
  const brain = renderHook(() => useBrain(read));
  brain.result.refresh();
  await flush();
  expect(brain.result.data?.chain).toEqual(['claude', 'codex']);

  // 断线：先乐观切成 codex，失败后回滚回 claude 并提示未收到确认。
  mode = 'cut';
  brain.result.setChain(['codex', 'claude']);
  expect(brain.result.data?.chain).toEqual(['codex', 'claude']);
  await flush();
  expect(brain.result.data?.chain).toEqual(['claude', 'codex']);
  expect(brain.result.error).toBe(UNCONFIRMED);

  // 服务端拒绝：回滚并透传服务端原因。
  mode = 'reject';
  brain.result.setChain(['codex', 'claude']);
  await flush();
  expect(brain.result.data?.chain).toEqual(['claude', 'codex']);
  expect(brain.result.error).toBe('参数无效');

  // 恢复后切换成功：落新顺序并清空报错。
  mode = 'ok';
  brain.result.setChain(['codex', 'claude']);
  await flush();
  expect(brain.result.data?.chain).toEqual(['codex', 'claude']);
  expect(brain.result.error).toBeNull();
});

it('权限卡：同一张的请求没回来前再点不发第二次，回来后可以再发', async () => {
  let answer!: (r: Response) => void;
  const read = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(path =>
    path.startsWith('/api/brain/permits/') ? new Promise<Response>(resolve => { answer = resolve; }) : Promise.resolve(json({}, 500)));
  const { decide } = renderHook(() => useBrain(read)).result;
  const permits = () => read.mock.calls.filter(([path]) => path.startsWith('/api/brain/permits/')).length;
  decide('card-1', 'approve');
  decide('card-1', 'reject');
  expect(permits()).toBe(1);
  answer(json({}));
  await flush();
  decide('card-1', 'approve');
  expect(permits()).toBe(2);
  answer(json({}));
  await flush();
});

it('渠道动作：断网回 null', async () => {
  expect(await channelAction(vi.fn(cut), 'telegram', 'disconnect')).toBeNull();
});

const stopIO = (stopResponse: Response) => {
  const warn = vi.fn();
  const read = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(async path =>
    path === '/api/agent/stop' ? stopResponse : json({ messages: [] }));
  const dispatch = vi.fn(); const known = { current: null }; const arrived = { current: new Set<string>() };
  const io = renderHook(() => useChatIO({ read, dispatch, known, arrived, conv: MAIN_CONV, warn })).result;
  return { io, warn, read };
};

it('停：被拒时把 core 的话交给 warn，状态照样重新读取', async () => {
  const { io, warn, read } = stopIO(json({ error: '这条对话没了' }, 404));
  io.stop();
  await flush();
  expect(warn).toHaveBeenCalledWith('这条对话没了');
  expect(read.mock.calls.some(([path]) => path.startsWith('/api/messages'))).toBe(true);
});

it('停：成功时不提示', async () => {
  const { io, warn, read } = stopIO(json({ stopped: true }));
  io.stop();
  await flush();
  expect(warn).not.toHaveBeenCalled();
  expect(read.mock.calls.some(([path]) => path.startsWith('/api/messages'))).toBe(true);
});
