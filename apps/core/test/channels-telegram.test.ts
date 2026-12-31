import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetch as undiciFetch } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGateway } from '../src/channels/gateway.ts';
import { ChannelManager } from '../src/channels/manager.ts';
import { createTelegram } from '../src/channels/telegram.ts';
import { yuanFixture } from './agent-helpers.ts';
import { fakeSink, until } from './fakes/fake-sink.ts';
import { startFakeTelegram, type FakeTelegram } from './fakes/telegram-server.ts';

let tg: FakeTelegram;
let stop: (() => Promise<void>) | undefined;
afterEach(async () => { vi.useRealTimers(); await stop?.(); stop = undefined; await tg.close(); });

async function boot(sinkOpts: Parameters<typeof fakeSink>[0] = {}, token?: string) {
  tg = await startFakeTelegram();
  const adapter = createTelegram({ env: { YUAN_SECRET_TELEGRAM_BOT_TOKEN: token ?? tg.token }, proxy: null, apiBase: tg.url });
  const s = fakeSink(sinkOpts);
  stop = () => adapter.stop();
  await adapter.start(s.sink);
  return { adapter, ...s };
}

describe('Telegram 适配器', () => {
  it('没有 token 就是 off，不发任何请求', async () => {
    tg = await startFakeTelegram();
    const adapter = createTelegram({ env: {}, runSecurity: async () => ({ status: 0, stdout: '' }), proxy: null, apiBase: tg.url });
    const { sink, states } = fakeSink();
    await adapter.start(sink);
    expect(states).toEqual([{ state: 'off' }]);
    expect(tg.calls).toEqual([]);
  });

  it('getMe 通过后报 connected；私聊文本带齐字段，先 receive 再推进游标', async () => {
    const order: string[] = [];
    const t = await boot({ onReceive: async () => { order.push('receive'); } });
    tg.pushText(777, 'hi 你好', { userId: 42, username: 'banzxyz' });
    await until(() => t.received.length === 1);
    expect(t.states.at(-1)).toEqual({ state: 'connected' });
    expect(t.received[0]).toMatchObject({
      channel: 'telegram', platformMsgId: '777:100', sender: '42', senderLabel: '@ba***yz', chatId: '777', text: 'hi 你好', files: [],
    });
    await until(() => t.sink.cursor() === '2');
    expect(order).toEqual(['receive']);
    await until(() => tg.confirmedOffset === 2);
  });

  it('没有用户名时用 id 脱敏；群聊忽略但游标照推', async () => {
    const t = await boot();
    tg.pushText(-100, '群里的话', { chatType: 'supergroup' });
    tg.pushText(123456789, '私聊');
    await until(() => t.received.length === 1);
    expect(t.received[0]?.senderLabel).toBe('12***89');
    await until(() => t.sink.cursor() === '3');
  });

  it('游标从 sink 续：offset 之前的不再收；同一 update 重推会再交给 Gateway', async () => {
    tg = await startFakeTelegram();
    const first = tg.pushText(5, 'old');
    tg.pushText(5, 'new');
    const adapter = createTelegram({ env: { YUAN_SECRET_TELEGRAM_BOT_TOKEN: tg.token }, proxy: null, apiBase: tg.url });
    const s = fakeSink({ cursor: '2' });
    stop = () => adapter.stop();
    await adapter.start(s.sink);
    await until(() => s.received.length === 1);
    expect(s.received[0]?.text).toBe('new');
    // 等它带着新游标来拉过再重推：早了的话，那次拉取会把放回去的旧消息一起清掉。
    await until(() => tg.confirmedOffset === 3);
    tg.repush(first);
    await until(() => s.received.length === 2);
    expect(s.received[1]?.platformMsgId).toBe(s.received[0] && `5:100`);
  });

  it('图片取最大一张，文档、语音、音频都存进 inbox', async () => {
    const t = await boot();
    tg.pushPhoto(9, Buffer.from('BIGPHOTO'), { caption: '看图' });
    tg.pushDocument(9, '报告.pdf', Buffer.from('PDF'));
    tg.pushVoice(9, Buffer.from('OGG'));
    tg.pushAudio(9, 'a.mp3', Buffer.from('MP3'));
    await until(() => t.received.length === 4);
    const [photo, doc, voice, audio] = t.received;
    expect(photo?.text).toBe('看图');
    expect(readFileSync(photo?.files[0] ?? '', 'utf8')).toBe('BIGPHOTO');
    expect(doc?.files[0]).toMatch(/报告\.pdf$/);
    expect(readFileSync(doc?.files[0] ?? '', 'utf8')).toBe('PDF');
    expect(voice?.text).toBe('[语音]');
    expect(readFileSync(voice?.files[0] ?? '', 'utf8')).toBe('OGG');
    expect(readFileSync(audio?.files[0] ?? '', 'utf8')).toBe('MP3');
  });

  it('发文本用 HTML 解析模式；发文件走 multipart', async () => {
    const t = await boot();
    await t.adapter.send({ chatId: '9' }, { kind: 'text', text: '<b>好</b>' });
    expect(tg.sentOf('sendMessage')).toEqual([{ method: 'sendMessage', chat_id: '9', text: '<b>好</b>', parse_mode: 'HTML' }]);
    const path = join(mkdtempSync(join(tmpdir(), 'yuan-tg-')), 'x.txt');
    writeFileSync(path, '文件内容');
    await t.adapter.send({ chatId: '9' }, { kind: 'file', path, name: '结果.txt' });
    const doc = tg.sentOf('sendDocument')[0];
    expect(doc).toMatchObject({ chat_id: '9', fileName: '结果.txt' });
    expect(doc?.fileBytes?.toString('utf8')).toBe('文件内容');
  });

  it('发送失败会抛，交给发送器重试', async () => {
    const t = await boot();
    tg.revoke();
    await expect(t.adapter.send({ chatId: '9' }, { kind: 'text', text: 'x' })).rejects.toThrow('Unauthorized');
  });

  it('打字中：on 时立刻发一次，之后每 4 秒补一次，off 停', async () => {
    const t = await boot();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await t.adapter.typing?.({ chatId: '9' }, true);
    expect(tg.sentOf('sendChatAction')).toHaveLength(1);
    vi.advanceTimersByTime(8000);
    await until(() => tg.sentOf('sendChatAction').length === 3);
    await t.adapter.typing?.({ chatId: '9' }, false);
    vi.advanceTimersByTime(8000);
    await new Promise((r) => setTimeout(r, 50));
    expect(tg.sentOf('sendChatAction')).toHaveLength(3);
  });

  it('回应：setMessageReaction 带数字消息号，❤ 不带 U+FE0F', async () => {
    const t = await boot();
    await t.adapter.react?.({ chatId: '9' }, '9:123', '👍');
    await t.adapter.react?.({ chatId: '9' }, '9:124', '❤️');
    expect(tg.sentOf('setMessageReaction')).toEqual([
      { method: 'setMessageReaction', chat_id: '9', message_id: 123, reaction: [{ type: 'emoji', emoji: '👍' }] },
      { method: 'setMessageReaction', chat_id: '9', message_id: 124, reaction: [{ type: 'emoji', emoji: '❤' }] },
    ]);
  });

  it('token 被拒（401）：disconnected 加人话、要看板摊开输入框，停止轮询', async () => {
    const t = await boot({}, 'wrong-token');
    await until(() => t.states.some((s) => s.state === 'disconnected'));
    expect(t.states.at(-1)).toEqual({ state: 'disconnected', error: 'Telegram 不认这个 bot token', setup: true });
    const calls = tg.calls.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(tg.calls.length).toBe(calls);
  });

});

// 断线按墙钟算：只假掉 Date，在请求失败的那一刻把钟往前拨，退避照真的等。
describe('Telegram 断线', () => {
  type Hooks = { before?: (url: string) => void; failed?: (nth: number) => void };
  async function flaky(hooks: Hooks) {
    tg = await startFakeTelegram();
    let fails = 0;
    const doFetch = (async (url: string, init?: object) => {
      try {
        hooks.before?.(url);
        return await undiciFetch(url, init);
      } catch (error) {
        hooks.failed?.(++fails);
        throw error;
      }
    }) as unknown as typeof fetch;
    const adapter = createTelegram({ env: { YUAN_SECRET_TELEGRAM_BOT_TOKEN: tg.token }, proxy: null, apiBase: tg.url, fetch: doFetch });
    const s = fakeSink();
    stop = () => adapter.stop();
    vi.useFakeTimers({ toFake: ['Date'] });
    await adapter.start(s.sink);
    return { ...s, names: () => s.states.map((p) => p.state) };
  }
  // until() 看的是被假掉的 Date：拨钟会让它当场超时。
  async function wait(cond: () => boolean, ms = 3000) {
    const end = performance.now() + ms;
    while (!cond()) {
      if (performance.now() > end) throw new Error('等待超时');
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  const jump = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

  it('短断（失败两次）：消息照收，从没报过 disconnected', async () => {
    let failures = 0;
    const t = await flaky({ failed: (n) => { failures = n; if (n === 1) tg.pushText(5, '睡醒后第一条'); } });
    await wait(() => t.names().includes('connected'));
    tg.failNext(2);
    await wait(() => t.received.length === 1, 8000);
    expect(failures).toBe(2);
    expect(t.received[0]?.text).toBe('睡醒后第一条');
    expect(t.names()).not.toContain('disconnected');
  });

  it('醒着连续断满 2 分钟才报 disconnected；长轮询通了才回 connected，消息补收', async () => {
    let failures = 0;
    let reportedEarly: boolean | undefined;
    let stateAtRetry: string | undefined;
    const t = await flaky({
      before: (url) => { if (failures === 3 && url.endsWith('/getUpdates')) stateAtRetry ??= t.names().at(-1); },
      failed: (n) => {
        failures = n;
        if (n === 1) tg.pushText(5, '断线期间');
        // 第 1、2、3 次失败落在第 0、70、140 秒。
        if (n === 3) reportedEarly = t.names().includes('disconnected');
        if (n > 1) jump(70);
      },
    });
    await wait(() => t.names().includes('connected'));
    tg.failNext(3);
    await wait(() => t.received.length === 1, 12_000);
    expect(reportedEarly).toBe(false);
    expect(stateAtRetry).toBe('disconnected');
    expect(t.received[0]?.text).toBe('断线期间');
    // ChannelManager 对相同状态去重，这里也只看变化。
    expect(t.names().filter((v, i, all) => v !== all[i - 1])).toEqual(['connecting', 'connected', 'disconnected', 'connected']);
  });

  it('两次失败隔了 1 小时（机器睡过去了）：不报 disconnected', async () => {
    let failures = 0;
    const t = await flaky({ failed: (n) => {
      failures = n;
      if (n === 1) tg.pushText(5, '醒来后');
      if (n === 2) jump(3600);
    } });
    await wait(() => t.names().includes('connected'));
    tg.failNext(2);
    await wait(() => t.received.length === 1, 8000);
    expect(failures).toBe(2);
    expect(t.names()).not.toContain('disconnected');
  });

  it('启动就连不上：第二次失败就报，通了回 connected', async () => {
    let calls = 0;
    let reportedAfterFirst: boolean | undefined;
    const t = await flaky({
      before: () => { if (++calls <= 2) throw new TypeError('fetch failed'); },
      failed: (n) => { if (n === 2) reportedAfterFirst = t.names().includes('disconnected'); },
    });
    await wait(() => t.names().at(-1) === 'connected', 8000);
    expect(reportedAfterFirst).toBe(false);
    expect(t.names()).toEqual(['connecting', 'disconnected', 'connected']);
  });

  it('等着重试的时候停掉（断开、退出元）：马上停完，不干等这一轮退避', async () => {
    let failures = 0;
    const t = await flaky({ before: () => { throw new TypeError('fetch failed'); }, failed: (n) => { failures = n; } });
    // 第 2 次失败后要退避 2 秒。
    await wait(() => failures === 2, 8000);
    expect(t.names()).toContain('disconnected');
    await new Promise((r) => setTimeout(r, 20));
    const start = performance.now();
    await stop?.();
    stop = undefined;
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('日志：同一原因一段断线只记一行、恢复再记一行，带真原因、不带 token', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lines = () => errors.mock.calls.filter((c) => c.includes('[telegram]')).map((c) => c.join(' '));
    let broken = 0;
    let failures = 0;
    const t = await flaky({
      before: (url) => {
        if (broken === 0 || !url.endsWith('/getUpdates')) return;
        broken--;
        const cause = Object.assign(new Error(`read ECONNRESET ${url}`), { code: 'ECONNRESET' });
        throw new TypeError('fetch failed', { cause });
      },
      failed: (n) => { failures = n; },
    });
    await wait(() => t.names().includes('connected'));
    broken = 2;
    await wait(() => lines().length >= 2, 8000);
    expect(failures).toBe(2);
    expect(lines()).toHaveLength(2);
    expect(lines()[0]).toContain('ECONNRESET');
    expect(lines()[1]).toContain('恢复');
    expect(lines().join('\n')).not.toContain(tg.token);
    errors.mockRestore();
  });
});

// 谁是主人在 Gateway 才认；附件却在适配器里先下载落盘，陌生人发文件会直接写进主人机器。
describe('Telegram 附件只收主人的', () => {
  async function rig(bound: boolean) {
    tg = await startFakeTelegram();
    const f = yuanFixture();
    const manager = new ChannelManager({ ledger: f.ledger, dataDir: f.dataDir, factories: [() => createTelegram({ env: { YUAN_SECRET_TELEGRAM_BOT_TOKEN: tg.token }, proxy: null, apiBase: tg.url })], emit: () => {}, log: () => {} });
    if (bound) manager.bind('telegram', { id: '42', label: 'ow***er', chatId: '42' });
    manager.start(createGateway({ ledger: f.ledger, writer: f.writer, yuan: f.yuan, emit: () => {}, manager, onDecided: () => {} }));
    stop = () => manager.stop();
    const inboxFiles = () => existsSync(join(f.dataDir, 'workspace', 'inbox')) ? readdirSync(join(f.dataDir, 'workspace', 'inbox')) : [];
    const inbound = () => f.ledger.db.prepare("SELECT body FROM inbound WHERE source='chat'").all() as { body: string }[];
    return { f, inboxFiles, inbound };
  }

  it('已绑定主人：别人发来的文件不下载、不落盘、不入账；主人的照收', async () => {
    const r = await rig(true);
    tg.pushDocument(99, '陌生人.pdf', Buffer.from('EVIL'), { userId: 99 });
    tg.pushDocument(42, '我的.pdf', Buffer.from('MINE'), { userId: 42 });
    await until(() => tg.confirmedOffset >= 3);
    expect(tg.calls.filter(c => c === 'getFile')).toHaveLength(1);
    expect(r.inboxFiles()).toEqual(['我的.pdf']);
    expect(r.inbound()).toHaveLength(1);
    expect(r.inbound()[0]?.body).toContain('我的.pdf');
  });

  it('还没绑定：带文件的消息不下载、不落盘（绑定只认纯文本的码）', async () => {
    const r = await rig(false);
    tg.pushDocument(99, '陌生人.pdf', Buffer.from('EVIL'), { userId: 99 });
    await until(() => tg.confirmedOffset >= 2);
    expect(tg.calls).not.toContain('getFile');
    expect(r.inboxFiles()).toEqual([]);
    expect(r.inbound()).toEqual([]);
  });
});
