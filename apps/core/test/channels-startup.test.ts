import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dump } from 'js-yaml';
import { expect, it } from 'vitest';
import type { ChannelsResponse, ChannelView } from '@yuan/shared';
import { createWeixin } from '../src/channels/weixin.ts';
import { createWhatsapp } from '../src/channels/whatsapp.ts';
import { createCore } from '../src/start.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';
import { startFakeWeixin } from './fakes/weixin-server.ts';
import { fakeWhatsapp } from './fakes/whatsapp-socket.ts';
import { boardClient, testConfig, waitFor } from './helpers.ts';

const slow = fileURLToPath(new URL('./fakes/fake-slow-mcp.ts', import.meta.url));
const OWNER = 'o9cq80_banz@im.wechat';

// 没装 baileys 就没有 WhatsApp 这个渠道（分发包里不带）。
it.skipIf(!existsSync(new URL('../node_modules/baileys', import.meta.url)))('外部工具还没连完：看板上微信、WhatsApp 就能扫码；这时发来的话在连完以后得到回答', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-slow-channels-'));
  const gate = join(dataDir, 'gate');
  const llm = await startFakeLLM();
  const wx = await startFakeWeixin();
  const wa = fakeWhatsapp();
  testConfig(dataDir, llm.baseUrl);
  writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { fake: { command: process.execPath, args: [slow, gate] } } }));
  let port = 0;
  const starting = createCore({ dataDir, env: { YUAN_TEST_KEY: 'k', PATH: process.env.PATH, HOME: dataDir }, port: 0,
    channels: [() => createWeixin({ apiBase: wx.url, cdnBase: wx.cdn }), () => createWhatsapp({ proxy: null, socket: wa.factory, download: wa.download })],
    output: (text) => { port ||= Number(/:(\d+)（绑定/.exec(text)?.[1] ?? 0); } });
  try {
    await waitFor(() => port > 0);
    const client = await boardClient(dataDir, port);
    const view = async (id: string): Promise<ChannelView | undefined> => ((await (await client('/api/channels')).json()) as ChannelsResponse).channels.find((c) => c.id === id);
    const login = (id: string) => client(`/api/channels/${id}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(await view('weixin')).toMatchObject({ state: 'off', login: true });
    expect(await view('whatsapp')).toMatchObject({ state: 'off', login: true });

    expect((await login('weixin')).ok).toBe(true);
    expect(await view('weixin')).toMatchObject({ state: 'needs_scan', qr: expect.stringContaining('fake.weixin') });
    wx.confirm(OWNER);
    await waitFor(async () => (await view('weixin'))?.state === 'connected');

    expect((await login('whatsapp')).ok).toBe(true);
    await waitFor(() => wa.sockets.length === 1);
    wa.qr();
    expect(await view('whatsapp')).toMatchObject({ state: 'needs_scan', qr: 'fake-wa-qr' });

    llm.plan.push({ text: '等到了才答你' });
    wx.pushText(OWNER, '你好');
    // 适配器已经收下这条，在等工具。
    await new Promise((r) => setTimeout(r, 500));
    expect(llm.requests).toHaveLength(0);
    expect(wx.sent).toEqual([]);

    writeFileSync(gate, '');
    await starting;
    await waitFor(() => wx.sent.some((s) => s.text.includes('等到了才答你')));
    expect(wx.sent.filter((s) => s.text.includes('等到了才答你'))).toHaveLength(1);
  } finally {
    writeFileSync(gate, '');
    await (await starting).close();
    await wx.close(); await llm.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 30_000);
