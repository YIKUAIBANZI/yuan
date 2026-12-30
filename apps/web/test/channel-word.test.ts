import { describe, expect, it } from 'vitest';
import type { ChannelView } from '@yuan/shared';
import { wordOf } from '../src/channel-text.ts';

/** 靠扫码的没有要填的密钥。 */
const scan = (p: Partial<ChannelView>): ChannelView => ({ id: 'weixin', label: '微信', state: 'off', owner: null, ...p });
const keyed = (p: Partial<ChannelView>): ChannelView => scan({ id: 'telegram', label: 'Telegram', fields: [{ id: 'telegram-bot-token', label: 'Bot token' }], ...p });
const linked = { owner: 'o9cq8…im' };

describe('渠道现在怎么说', () => {
  it('没登录过的扫码渠道是「未登录 / 扫码登录」，靠密钥的仍是「未配置 / 配置」', () => {
    expect(wordOf(scan({}))).toEqual({ status: '未登录', tone: 'no', action: '扫码登录' });
    expect(wordOf(keyed({}))).toEqual({ status: '未配置', tone: 'no', action: '配置' });
  });
  it('没登录过就谈不上断开：还是「未登录」；靠密钥的断线照旧', () => {
    expect(wordOf(scan({ state: 'disconnected' }))).toEqual({ status: '未登录', tone: 'no', action: '扫码登录' });
    expect(wordOf(keyed({ state: 'disconnected' }))).toEqual({ status: '连接已断开', tone: 'warn', action: '重新连接' });
  });
  it('码过期了、手机上退出了：都是「待扫码 / 扫码」', () => {
    expect(wordOf(scan({ state: 'needs_scan', error: '二维码过期了，换一张。' }))).toEqual({ status: '待扫码', tone: 'warn', action: '扫码' });
    expect(wordOf(scan({ state: 'needs_scan', ...linked, error: '手机上退出了 WhatsApp，重新扫码。' }))).toEqual({ status: '待扫码', tone: 'warn', action: '扫码' });
  });
  it('登录过的断线了：「连接已断开 / 重新连接」，不叫他重新扫', () => {
    expect(wordOf(scan({ state: 'disconnected', ...linked }))).toEqual({ status: '连接已断开', tone: 'warn', action: '重新连接' });
  });
  it('连着的就是「已连接」，不知道是谁也一样', () => {
    expect(wordOf(scan({ state: 'connected' }))).toEqual({ status: '已连接', tone: 'ink', action: null });
  });
});
