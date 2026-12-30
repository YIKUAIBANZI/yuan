/* eslint-disable @typescript-eslint/no-non-null-assertion -- 下标和查找都在剧本自己造出来的范围里 */
import { createCipheriv } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WAMessage } from 'baileys';
import { afterEach, expect, it, vi } from 'vitest';
import type { ChannelId } from '@yuan/shared';
import { createFeishu } from '../../src/channels/feishu.ts';
import { ChannelManager } from '../../src/channels/manager.ts';
import { createTelegram } from '../../src/channels/telegram.ts';
import type { Incoming } from '../../src/channels/types.ts';
import { createWeixin } from '../../src/channels/weixin.ts';
import { createWhatsapp } from '../../src/channels/whatsapp.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { fakeFeishu } from '../fakes/feishu.ts';
import { until } from '../fakes/fake-sink.ts';
import { fakeWhatsapp, WA_ME } from '../fakes/whatsapp-socket.ts';
import { memoryTelegram } from './channels-fakes.ts';
import { forAll } from './kit.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const PEOPLE = ['11', '22', '33'] as const;

it('不是已绑定主人发来的附件，任何渠道都不下载、不落盘', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-prop-owner-'));
  const ledger = new Ledger(dataDir);
  const inbox = () => { try { return readdirSync(join(dataDir, 'workspace', 'inbox')).length; } catch { return 0; } };
  const got: Incoming[] = [];
  let downloads = 0;
  const enc = createCipheriv('aes-128-ecb', Buffer.alloc(16), null);
  const cipher = Buffer.concat([enc.update(Buffer.from('x')), enc.final()]);

  const tg = memoryTelegram((m) => { if (m === 'getFile' || m === 'download') downloads++; });
  const fs = fakeFeishu();
  const get = fs.client.im.messageResource.get;
  fs.client.im.messageResource.get = (p) => { downloads++; return get(p); };
  const wa = fakeWhatsapp();
  const wxQueue: unknown[] = [];
  let wxWake: (() => void) | undefined;
  vi.stubGlobal('fetch', async (url: URL | string, init?: { signal?: AbortSignal }) => {
    if (String(url).includes('download')) { downloads++; return new Response(new Uint8Array(cipher)); }
    if (!wxQueue.length) await new Promise<void>((resolve, reject) => { wxWake = resolve; init?.signal?.addEventListener('abort', () => reject(new Error('停了'))); });
    return new Response(JSON.stringify({ ret: 0, msgs: wxQueue.splice(0) }));
  });

  const manager = new ChannelManager({ ledger, dataDir, emit: () => {}, log: () => {}, factories: [
    () => createTelegram({ env: { YUAN_SECRET_TELEGRAM_BOT_TOKEN: 't' }, proxy: null, fetch: tg.fetch }),
    () => createFeishu({ env: { YUAN_SECRET_FEISHU_APP_ID: 'a', YUAN_SECRET_FEISHU_APP_SECRET: 's' }, wsFactory: fs.wsFactory, client: fs.client }),
    () => createWeixin({ apiBase: 'http://wx.invalid', cdnBase: 'http://wx.invalid/c2c' }),
    () => createWhatsapp({ proxy: null, socket: wa.factory, download: async () => { downloads++; return Buffer.from('x'); } }),
  ] });
  // 微信和 WhatsApp 要有登录态才肯收。
  for (const id of ['weixin', 'whatsapp']) mkdirSync(join(dataDir, 'secrets', id), { recursive: true });
  writeFileSync(join(dataDir, 'secrets/weixin/creds.json'), JSON.stringify({ token: 't', botId: 'b', userId: 'u', baseUrl: 'http://wx.invalid' }));
  writeFileSync(join(dataDir, 'secrets/whatsapp/creds.json'), JSON.stringify({ me: { id: `${WA_ME}:7@s.whatsapp.net` } }));
  manager.start(async (m) => { got.push(m); });
  await until(() => wa.sockets.length === 1);
  await new Promise((r) => setTimeout(r, 20));
  wa.sockets[0]!.user = { id: `${WA_ME}:7@s.whatsapp.net` };

  let seq = 0;
  const seen = { stranger: 0, owner: 0 };
  await forAll((d) => ({
    channel: d.pick(['telegram', 'feishu', 'weixin', 'whatsapp'] as const),
    bound: d.pick([null, ...PEOPLE]),
    sender: d.pick(PEOPLE),
    kind: d.int(0, 3),
  }), async ({ channel, bound, sender, kind }) => {
    ledger.db.prepare('DELETE FROM channel_bindings').run();
    const ME = `${WA_ME}@s.whatsapp.net`;
    // WhatsApp 认主人靠「自己的聊天」，绑定号固定是本机号。
    const owner = bound && (channel === 'whatsapp' ? ME : bound);
    if (owner) manager.bind(channel as ChannelId, { id: owner, label: 'x', chatId: owner });
    const mine = channel === 'whatsapp' ? sender === bound : bound !== null && sender === bound;
    const before = { files: inbox(), downloads, got: got.length };
    const id = ++seq;
    if (channel === 'telegram') {
      const file = { file_id: 'f', file_name: 'a.bin' };
      tg.push({ update_id: id, message: { message_id: id, chat: { id: Number(sender), type: 'private' }, from: { id: Number(sender) }, ...([{ photo: [file] }, { document: file }, { voice: file }, { audio: file }][kind]) } });
      await until(() => got.length > before.got);
    } else if (channel === 'feishu') {
      const who = { openId: sender };
      await [() => fs.emitImage(Buffer.from('x'), who), () => fs.emitFile('a.pdf', Buffer.from('x'), who), () => fs.emitAudio(Buffer.from('x'), who), () => fs.emitFile('b', Buffer.from('x'), who)][kind]!();
    } else if (channel === 'weixin') {
      const media = { full_url: 'http://wx.invalid/download', aes_key: Buffer.alloc(16).toString('base64') };
      wxQueue.push({ message_id: id, message_type: 1, from_user_id: sender, item_list: [[{ type: 2, image_item: { media } }, { type: 4, file_item: { media, file_name: 'w' } }, { type: 5, video_item: { media } }, { type: 2, image_item: { media } }][kind]] });
      wxWake?.();
      await until(() => got.length > before.got);
    } else {
      // 别人发来的：不是自己发的，或者不在自己的聊天里。
      const key = sender === bound ? { fromMe: true, remoteJid: ME } : sender === '11' ? { fromMe: false, remoteJid: ME } : { fromMe: kind % 2 === 0, remoteJid: `${sender}@s.whatsapp.net` };
      const message = [{ imageMessage: {} }, { documentMessage: { fileName: 'd' } }, { audioMessage: {} }, { videoMessage: {} }][kind]!;
      wa.sockets[0]!.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: `w${id}`, ...key }, message } as WAMessage] });
      if (sender === bound) await until(() => got.length > before.got);
      else await new Promise((r) => setTimeout(r, 1));
    }
    const isOwner = channel === 'whatsapp' ? sender === bound : mine;
    if (isOwner) { seen.owner++; expect([downloads > before.downloads, inbox() > before.files]).toEqual([true, true]); }
    else { seen.stranger++; expect([downloads - before.downloads, inbox() - before.files]).toEqual([0, 0]); }
  }, { runs: 200 });
  // 两边都得真走到，陌生人这边是被测的条件。
  expect(seen.stranger).toBeGreaterThan(60);
  expect(seen.owner).toBeGreaterThan(20);
  await manager.stop();
  ledger.close();
});
