import { expect, it, vi } from 'vitest';
import type { SpeechCommand, SpeechEvent } from '@yuan/shared';
import { aroundSpeech, insertSpeech, nextBits, SpeechInput } from '../src/speech.ts';
import type { SpeechBit } from '../src/speech.ts';

function setup() {
  const target = new EventTarget();
  const postMessage = vi.fn<(command: SpeechCommand) => Promise<unknown>>().mockResolvedValue(null);
  const changed = vi.fn(), final = vi.fn(), error = vi.fn(), level = vi.fn();
  const input = new SpeechInput(target, { postMessage }, { changed, final, error, level });
  const emit = (event: Omit<SpeechEvent, 'sessionId'> & { text?: string; reason?: string; message?: string; code?: string; value?: number }, sessionId = postMessage.mock.calls[0]?.[0].sessionId) => {
    target.dispatchEvent(new CustomEvent('yuan:speech', { detail: { sessionId, ...event } }));
  };
  return { input, emit, postMessage, changed, final, error, level, target };
}

it('开始订阅后才请求采音；ready 才显示录音，partial 是可替换预览，final 只落字一次，静音 end 回待机', () => {
  const s = setup();
  s.input.toggle();
  expect(s.postMessage).toHaveBeenCalledWith({ op: 'start', sessionId: expect.any(String), source: 'microphone', locale: 'zh-CN' });
  expect(s.changed).toHaveBeenLastCalledWith({ state: 'starting', partial: '' });
  s.emit({ type: 'ready' });
  expect(s.changed).toHaveBeenLastCalledWith({ state: 'listening', partial: '' });
  s.emit({ type: 'partial', text: '试' }); s.emit({ type: 'partial', text: '试一下' });
  expect(s.changed).toHaveBeenLastCalledWith({ state: 'listening', partial: '试一下' });
  expect(s.final).not.toHaveBeenCalled();
  s.emit({ type: 'input_end', reason: 'silence' });
  expect(s.changed).toHaveBeenLastCalledWith({ state: 'finishing', partial: '试一下' });
  s.emit({ type: 'final', text: '试一下。' }); s.emit({ type: 'final', text: '试一下。' });
  expect(s.final).toHaveBeenCalledExactlyOnceWith('试一下。');
  s.emit({ type: 'end', reason: 'silence' });
  expect(s.changed).toHaveBeenLastCalledWith({ state: 'idle', partial: '' });
});

it('再点停止发送 finish，等待最终结果；处理中连点不重复提交', () => {
  const s = setup(); s.input.toggle(); s.emit({ type: 'ready' });
  s.input.toggle(); s.input.toggle();
  expect(s.postMessage.mock.calls.map(([request]) => request.op)).toEqual(['start', 'finish']);
  expect(s.changed).toHaveBeenLastCalledWith({ state: 'finishing', partial: '' });
  s.emit({ type: 'final', text: '最终文本' }); s.emit({ type: 'end', reason: 'stopped' });
  expect(s.final).toHaveBeenCalledWith('最终文本');
});

it('取消或切走后摘掉监听，旧会话结果和其他会话不能写入新草稿', () => {
  const s = setup(); s.input.toggle();
  const old = s.postMessage.mock.calls[0]?.[0].sessionId;
  s.input.cancel();
  s.emit({ type: 'final', text: '旧结果' }, old);
  s.input.toggle();
  s.emit({ type: 'final', text: '旧结果' }, old);
  s.emit({ type: 'final', text: '别人的结果' }, 'another');
  expect(s.final).not.toHaveBeenCalled();
  expect(s.postMessage.mock.calls.map(([request]) => request.op)).toEqual(['start', 'cancel', 'start']);
  s.input.cancel();
});

it('请求权限期间再点是取消；原生错误原样显示且结束后可以重试', async () => {
  const s = setup(); s.input.toggle(); s.input.toggle();
  expect(s.postMessage.mock.calls.map(([request]) => request.op)).toEqual(['start', 'cancel']);
  s.postMessage.mockRejectedValueOnce(new Error('请在系统设置中允许麦克风')); s.input.toggle();
  await vi.waitFor(() => expect(s.error).toHaveBeenLastCalledWith('请在系统设置中允许麦克风'));
  expect(s.changed).toHaveBeenLastCalledWith({ state: 'idle', partial: '' });
  s.input.toggle(); s.emit({ type: 'error', code: 'unavailable', message: '本机识别模型尚未就绪' }, s.postMessage.mock.calls.at(-1)?.[0].sessionId);
  expect(s.error).toHaveBeenLastCalledWith('本机识别模型尚未就绪');
  s.input.cancel();
});

it('普通浏览器明确提示桌面端，不调用浏览器云识别', () => {
  const error = vi.fn();
  new SpeechInput(new EventTarget(), undefined, { error, changed: vi.fn(), final: vi.fn() }).toggle();
  expect(error).toHaveBeenCalledWith('语音输入需要在 Mac 桌面端使用');
});

it('最终文本替换开始时的选区；听写期间手动编辑则追加，空结果不改草稿', () => {
  const anchor = { draft: '前旧字后', start: 1, end: 3 };
  expect(insertSpeech('前旧字后', '新字', anchor)).toBe('前新字后');
  expect(insertSpeech('手动改过', '新字', anchor)).toBe('手动改过 新字');
  expect(insertSpeech('手动改过 ', '新字', anchor)).toBe('手动改过 新字');
  expect(insertSpeech('前旧字后', '', anchor)).toBe('前旧字后');
});

it('音量只在正在听时转给界面：准备中、收尾中、别的会话的都不转', () => {
  const s = setup(); s.input.toggle();
  s.emit({ type: 'level', value: 0.5 });
  s.emit({ type: 'ready' });
  s.emit({ type: 'level', value: 0.8 });
  s.emit({ type: 'level', value: 0.9 }, 'other-session');
  s.emit({ type: 'input_end', reason: 'stopped' });
  s.emit({ type: 'level', value: 0.3 });
  expect(s.level.mock.calls).toEqual([[0.8]]);
});

const shown = (bits: SpeechBit[]) => bits.map(bit => [bit.text, bit.how]);

it('预览里接着说的字算新的；中间改口只有那一段算改的；只补一个标点算新的', () => {
  const first = nextBits([], '今天天气');
  const more = nextBits(first, '今天天气很好');
  expect(shown(more)).toEqual([['今天天气', 'new'], ['很好', 'new']]);
  expect(shown(nextBits(more, '今天天汽很好'))).toEqual([['今天天', 'still'], ['汽', 'fix'], ['很好', 'still']]);
  expect(shown(nextBits(more, '今天天气，很好'))).toEqual([['今天天气', 'new'], ['，', 'new'], ['很好', 'still']]);
});

it('预览的小段拼起来总是最新整句；同样的文本再来一次原样返回', () => {
  let bits: SpeechBit[] = [];
  for (const text of ['帮我', '帮我看', '帮你看一下', '帮你看一下。', '看一下', '']) {
    bits = nextBits(bits, text);
    expect(bits.map(bit => bit.text).join('')).toBe(text);
    expect(nextBits(bits, text)).toBe(bits);
  }
});

it('听写前后文：草稿没动过按选区切开；手改过就接在末尾并补空格', () => {
  const anchor = { draft: '前旧字后', start: 1, end: 3 };
  expect(aroundSpeech('前旧字后', anchor)).toEqual(['前', '后']);
  expect(aroundSpeech('手动改过', anchor)).toEqual(['手动改过 ', '']);
  expect(aroundSpeech('手动改过 ', anchor)).toEqual(['手动改过 ', '']);
  expect(aroundSpeech('', anchor)).toEqual(['', '']);
});
