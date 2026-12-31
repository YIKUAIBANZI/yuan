import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFeishu } from '../src/channels/feishu.ts';
import { fakeFeishu } from './fakes/feishu.ts';
import { fakeSink } from './fakes/fake-sink.ts';

const env = { YUAN_SECRET_FEISHU_APP_ID: 'cli_x', YUAN_SECRET_FEISHU_APP_SECRET: 'sec' };
let stop: (() => Promise<void>) | undefined;
afterEach(async () => { await stop?.(); stop = undefined; });

async function boot(e: NodeJS.ProcessEnv = env) {
  const fs = fakeFeishu();
  const adapter = createFeishu({ env: e, runSecurity: async () => ({ status: 0, stdout: '' }), wsFactory: fs.wsFactory, client: fs.client });
  const s = fakeSink();
  stop = () => adapter.stop();
  await adapter.start(s.sink);
  return { fs, adapter, ...s };
}

describe('飞书适配器', () => {
  it('缺 App ID 或 Secret 就是 off', async () => {
    const a = await boot({ YUAN_SECRET_FEISHU_APP_ID: 'cli_x' });
    expect(a.states).toEqual([{ state: 'off' }]);
    const b = await boot({});
    expect(b.states).toEqual([{ state: 'off' }]);
  });

  it('连接状态：connecting → connected → 断线 → 重连；初次失败给中文提示', async () => {
    const { fs, states } = await boot();
    fs.ready(); fs.reconnecting(); fs.reconnected(); fs.fail(new Error('boom'));
    expect(states.map((s) => s.state)).toEqual(['connecting', 'connected', 'disconnected', 'connected', 'disconnected']);
    expect(states.at(-1)?.error).toContain('飞书');
  });

  it('私聊文本带齐字段并等 receive 完才应答；群聊忽略', async () => {
    const { fs, received } = await boot();
    await fs.emitText('oc_chat', '你好', { messageId: 'om_1' });
    expect(received).toEqual([{
      channel: 'feishu', platformMsgId: 'om_1', sender: 'ou_7c1234567890ab9f2a', senderLabel: 'ou_7…9f2a',
      chatId: 'oc_chat', text: '你好', files: [],
    }]);
    await fs.emitText('oc_group', '群里说话', { chatType: 'group' });
    expect(received).toHaveLength(1);
  });

  it('图片、文件、语音下载进 inbox', async () => {
    const { fs, received } = await boot();
    await fs.emitImage(Buffer.from('png-bytes'));
    await fs.emitFile('报告.pdf', Buffer.from('pdf-bytes'));
    await fs.emitAudio(Buffer.from('opus-bytes'));
    expect(received.map((m) => [m.text, m.files.map((p) => basename(p))])).toEqual([
      ['', [expect.stringMatching(/^image-.*\.png$/)]], ['', ['报告.pdf']], ['[语音]', [expect.stringMatching(/^audio-.*\.opus$/)]],
    ]);
    expect(readFileSync(received[1]?.files[0] as string, 'utf8')).toBe('pdf-bytes');
  });

  it('陌生人发文件：不下载、不落盘，消息照旧交给 receive；主人的照收', async () => {
    const { fs, received, sink, dir } = await boot();
    sink.isOwner = (id) => id === 'ou_owner';
    const get = vi.spyOn(fs.client.im.messageResource, 'get');
    await fs.emitFile('陌生人.pdf', Buffer.from('EVIL'), { openId: 'ou_stranger' });
    expect(get).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ sender: 'ou_stranger', files: [] });
    await fs.emitFile('我的.pdf', Buffer.from('MINE'), { openId: 'ou_owner' });
    expect(readdirSync(dir)).toEqual(['我的.pdf']);
    expect(received[1]?.files).toHaveLength(1);
  });

  it('下载超过预算：先收文字并说明，不拖过 3 秒', async () => {
    const { fs, received } = await boot();
    fs.downloadDelayMs = 3000;
    const t0 = Date.now();
    await fs.emitFile('大.zip', Buffer.from('z'));
    expect(Date.now() - t0).toBeLessThan(2800);
    expect(received[0]?.files).toEqual([]);
    expect(received[0]?.text).toContain('大.zip');
  });

  it('文本发成带 markdown 的卡片', async () => {
    const { fs, adapter } = await boot();
    await adapter.send({ chatId: 'oc_1' }, { kind: 'text', text: '**好**' });
    expect(fs.messages).toEqual([{ receive_id: 'oc_1', msg_type: 'interactive', content: { config: { wide_screen_mode: true }, elements: [{ tag: 'markdown', content: '**好**' }] } }]);
  });

  it('文件先上传再发；图片走 image；发送失败会抛', async () => {
    const { fs, adapter, dir } = await boot();
    const doc = join(dir, 'a.txt'); const img = join(dir, 'p.PNG');
    writeFileSync(doc, 'hello'); writeFileSync(img, 'pix');
    await adapter.send({ chatId: 'oc_1' }, { kind: 'file', path: doc, name: 'a.txt' });
    await adapter.send({ chatId: 'oc_1' }, { kind: 'file', path: img, name: 'p.PNG' });
    expect(fs.uploads.map((u) => [u.kind, u.name])).toEqual([['file', 'a.txt'], ['image', undefined]]);
    expect(fs.messages.map((m) => [m.msg_type, m.content])).toEqual([['file', { file_key: 'fk-1' }], ['image', { image_key: 'ik-2' }]]);
    fs.failNextSend = true;
    await expect(adapter.send({ chatId: 'oc_1' }, { kind: 'text', text: 'x' })).rejects.toThrow('feishu send failed');
  });

  it('打字中是来话上的表情：开加、关撤', async () => {
    const { fs, adapter } = await boot();
    await adapter.typing?.({ chatId: 'oc_1' }, true, 'om_9');
    expect(fs.reactions).toEqual([{ message_id: 'om_9', reaction_id: 'r-1' }]);
    await adapter.typing?.({ chatId: 'oc_1' }, false);
    expect(fs.reactions).toEqual([]);
    expect(fs.reactionLog).toEqual(['add om_9 OnIt', 'remove om_9']);
  });

  it('回应：按表情换成飞书的名字；打字中收起时不被撤掉', async () => {
    const { fs, adapter } = await boot();
    await adapter.typing?.({ chatId: 'oc_1' }, true, 'om_9');
    await adapter.typing?.({ chatId: 'oc_1' }, false);
    for (const e of ['👍', '👌', '❤️', '🎉'] as const) await adapter.react?.({ chatId: 'oc_1' }, 'om_9', e);
    expect(fs.reactionLog.slice(2)).toEqual(['add om_9 THUMBSUP', 'add om_9 OK', 'add om_9 HEART', 'add om_9 PARTY']);
    await adapter.typing?.({ chatId: 'oc_1' }, true, 'om_10');
    await adapter.react?.({ chatId: 'oc_1' }, 'om_10', '👍');
    await adapter.typing?.({ chatId: 'oc_1' }, false);
    expect(fs.reactions.map((r) => r.message_id)).toEqual(['om_9', 'om_9', 'om_9', 'om_9', 'om_10']);
    expect(fs.reactionLog.at(-1)).toBe('remove om_10');
  });

  it('还在读钥匙串时就被断开：读完也不再建长连接', async () => {
    const fs = fakeFeishu();
    let release!: () => void;
    const keychain = new Promise<void>((r) => { release = r; });
    const wsFactory = vi.fn(fs.wsFactory);
    const adapter = createFeishu({ env: {}, runSecurity: async () => { await keychain; return { status: 0, stdout: 'x' }; }, wsFactory, client: fs.client });
    const { sink, states } = fakeSink();
    const starting = adapter.start(sink);
    await adapter.stop();
    release();
    await starting;
    expect(wsFactory).not.toHaveBeenCalled();
    expect(states).toEqual([]);
  });

  it('stop 关掉 ws', async () => {
    const { fs, adapter } = await boot();
    await adapter.stop();
    expect(fs.closed).toBe(true);
  });
});
