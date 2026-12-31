import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { SpeechCommand } from '@yuan/shared';
import { MAIN_CONV } from '@yuan/shared';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('./intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { mountBoard, stubBoard } from './board-harness.ts';
import { renderHook } from './intro-harness.ts';
import { Composer } from '../src/composer.tsx';
import { SpeechLine } from '../src/speech-line.tsx';
import { useSpeech } from '../src/use-speech.ts';

type Element = ReactElement<{ children?: unknown; 'aria-label'?: string; role?: string; disabled?: boolean; onClick?: () => unknown }>;
function nodes(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const e = value as Element; return [e, ...nodes(e.props.children)];
}
const http = vi.fn<typeof fetch>();
/** 挂一块看板；extra 并进 window（Mac 壳的听写桥挂在那儿）。 */
const open = (extra: Record<string, unknown> = {}) => {
  const page = stubBoard(extra);
  return { ...mountBoard(), dispatch: page.dispatch };
};
const props = () => open().composer();
beforeEach(() => { http.mockReset(); http.mockImplementation(async () => new Response('{}', { status: 404 })); vi.stubGlobal('fetch', http); });
afterEach(() => vi.unstubAllGlobals());
const posted = () => http.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');

// Windows 上没有语音输入，不画话筒。
it.skipIf(process.platform === 'win32')('现成草稿也有话筒；录音时字出现后停止钮仍在，处理中防止重复停止', () => {
  const base = props();
  const filled = nodes(Composer({ ...base, draft: '已打的字' }));
  expect(filled.some(e => e.props['aria-label'] === '语音输入')).toBe(true);
  expect(filled.some(e => e.props['aria-label'] === '发送')).toBe(true);
  const recording = nodes(Composer({ ...base, draft: '已打的字', speechState: 'listening', speechPartial: '正在识别的字' }));
  expect(recording.some(e => e.props['aria-label'] === '停止语音输入' && !e.props.disabled)).toBe(true);
  expect(recording.some(e => e.props['aria-label'] === '发送')).toBe(false);
  expect(recording.find(e => e.props.role === 'status')?.props.children).toBe('正在识别的字');
  const finishing = nodes(Composer({ ...base, speechState: 'finishing' }));
  expect(finishing.find(e => e.props['aria-label'] === '停止语音输入')?.props.disabled).toBe(true);
});

it('真实 Board 话筒入口请求本机识别，partial 不动草稿、final 填输入框且不发 HTTP 消息', () => {
  const postMessage = vi.fn<(command: SpeechCommand) => Promise<unknown>>().mockResolvedValue(null);
  const board = open({ webkit: { messageHandlers: { yuanSpeech: { postMessage } } } });
  board.composer().onMic();
  const sessionId = postMessage.mock.calls[0]?.[0].sessionId;
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ op: 'start', source: 'microphone' }));
  board.dispatch(new CustomEvent('yuan:speech', { detail: { sessionId, type: 'partial', text: '你好' } }));
  expect(board.composer().draft).toBe('');
  board.dispatch(new CustomEvent('yuan:speech', { detail: { sessionId, type: 'final', text: '你好，元。' } }));
  expect(board.composer().draft).toBe('你好，元。');
  expect(posted()).toEqual([]);
  board.dispatch(new CustomEvent('yuan:speech', { detail: { sessionId, type: 'end', reason: 'silence' } }));
});

it('hook 在切对话或卸载时取消采音并摘监听，迟到文本不再改草稿', () => {
  const target = new EventTarget();
  const removeEventListener = vi.fn(target.removeEventListener.bind(target));
  const postMessage = vi.fn<(command: SpeechCommand) => Promise<unknown>>().mockResolvedValue(null);
  vi.stubGlobal('window', { addEventListener: target.addEventListener.bind(target), removeEventListener, webkit: { messageHandlers: { yuanSpeech: { postMessage } } } });
  const setDraft = vi.fn();
  const textarea = { current: null }; const warn = vi.fn();
  const speech = renderHook(() => useSpeech('first', '原草稿', setDraft, textarea, warn));
  speech.result.toggle();
  const sessionId = postMessage.mock.calls[0]?.[0].sessionId;
  speech.unmount();
  expect(postMessage).toHaveBeenLastCalledWith({ op: 'cancel', sessionId });
  expect(removeEventListener).toHaveBeenCalledWith('yuan:speech', expect.any(Function));
  target.dispatchEvent(new CustomEvent('yuan:speech', { detail: { sessionId, type: 'final', text: '迟到的结果' } }));
  expect(setDraft).not.toHaveBeenCalled();
});

it('录音时重选当前对话保持听写，最终文字仍只进当前草稿', () => {
  const postMessage = vi.fn<(command: SpeechCommand) => Promise<unknown>>().mockResolvedValue(null);
  const board = open({ webkit: { messageHandlers: { yuanSpeech: { postMessage } } } });
  expect(board.sidebar().conv).toBe(MAIN_CONV);
  board.composer().onMic();
  const sessionId = postMessage.mock.calls[0]?.[0].sessionId;
  const emit = (type: string, text?: string) => board.dispatch(new CustomEvent('yuan:speech', { detail: { sessionId, type, text, reason: 'stopped' } }));
  emit('ready');
  emit('partial', '还在说');
  board.sidebar().onOpen(board.sidebar().conv);
  expect(postMessage.mock.calls.map(([command]) => command.op)).toEqual(['start']);
  emit('partial', '还在说完这句话');
  expect(board.composer().draft).toBe('');
  emit('final', '还在说完这句话。');
  emit('end');
  expect(board.composer().draft).toBe('还在说完这句话。');
  expect(posted()).toEqual([]);
});

it('录音时切到另一条对话才取消听写，迟到结果不污染新草稿', async () => {
  const postMessage = vi.fn<(command: SpeechCommand) => Promise<unknown>>().mockResolvedValue(null);
  const board = open({ webkit: { messageHandlers: { yuanSpeech: { postMessage } } } });
  board.composer().onMic();
  const sessionId = postMessage.mock.calls[0]?.[0].sessionId;
  board.dispatch(new CustomEvent('yuan:speech', { detail: { sessionId, type: 'ready' } }));
  board.sidebar().onOpen('another-conversation');
  expect(postMessage.mock.calls.map(([command]) => command.op)).toEqual(['start', 'cancel']);
  board.dispatch(new CustomEvent('yuan:speech', { detail: { sessionId, type: 'final', text: '旧对话未说完的话' } }));
  expect(board.sidebar().conv).toBe('another-conversation');
  expect(board.composer().draft).toBe('');
  await vi.waitFor(() => expect(http).toHaveBeenCalledWith('/api/messages?conv=another-conversation', expect.any(Object)));
  expect(posted()).toEqual([]);
});

it('句内 @ 高亮和话筒同框：看板同时接上高亮底层和听写，录音时高亮还在、没有芯片托盘', () => {
  const base = props();
  expect(Array.isArray(base.highlights)).toBe(true);
  expect(base.backdropRef).toBeDefined();
  expect(base.speechState).toBe('idle');
  const tree = nodes(Composer({ ...base, draft: '@codex 修这个', highlights: [{ text: '@codex', kind: 'mention' }, { text: ' 修这个' }],
    speechState: 'listening', speechPartial: '接着说' }));
  const mark = tree.find(e => e.type === 'mark') as ReactElement<{ children?: unknown; 'data-kind'?: string }> | undefined;
  expect(mark?.props['data-kind']).toBe('mention');
  expect(mark?.props.children).toBe('@codex');
  expect(tree.find(e => e.props.role === 'status')?.props.children).toBe('接着说');
  expect(tree.some(e => e.props['aria-label'] === '停止语音输入')).toBe(true);
  expect(tree.some(e => e.props['aria-label'] === '已选命令与指派')).toBe(false);
});

it.skipIf(process.platform === 'win32')('点话筒和停止钮都不抢输入框焦点', () => {
  const base = props();
  const press = (tree: Element[], label: string) => {
    const button = tree.find(e => e.props['aria-label'] === label) as ReactElement<{ onMouseDown?: (e: { preventDefault: () => void }) => void }>;
    const preventDefault = vi.fn();
    button.props.onMouseDown?.({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
  };
  press(nodes(Composer(base)), '语音输入');
  press(nodes(Composer({ ...base, speechState: 'starting' })), '取消语音输入');
  press(nodes(Composer({ ...base, speechState: 'listening' })), '停止语音输入');
});

it('录音时输入框里的预览拿到识别中的字、草稿前后文和音量', () => {
  const base = props();
  const levelRef = { current: 0 };
  expect(nodes(Composer({ ...base, speechLevelRef: levelRef })).some(e => e.type === SpeechLine)).toBe(false);
  const listening = nodes(Composer({ ...base, draft: '前后', speechState: 'listening', speechPartial: '中间', speechAround: ['前', '后'], speechLevelRef: levelRef }));
  expect(listening.find(e => e.type === SpeechLine)?.props).toMatchObject({ state: 'listening', partial: '中间', around: ['前', '后'], levelRef });
});
