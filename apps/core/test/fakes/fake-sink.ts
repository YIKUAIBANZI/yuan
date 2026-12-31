import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChannelSink, Incoming, StatePatch } from '../../src/channels/types.ts';

/** 记录式 ChannelSink：适配器测试用。received 是 receive 过的消息，states 是 setState 的历史。 */
export function fakeSink(opts: { cursor?: string; onReceive?: (m: Incoming) => Promise<void> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-sink-'));
  const received: Incoming[] = [];
  const states: StatePatch[] = [];
  let cursor = opts.cursor ?? null;
  const sink: ChannelSink = {
    async receive(m) { await opts.onReceive?.(m); received.push(m); },
    setState: (p) => { states.push(p); },
    bindOwner: () => undefined,
    cursor: () => cursor,
    setCursor: (v) => { cursor = v; },
    secretsDir: dir,
    // 适配器单测里谁发来的都算主人；陌生人不下附件在 channels-telegram 用真 ChannelManager 测。
    isOwner: () => true,
    saveInbox(name, bytes) { const p = join(dir, name); writeFileSync(p, bytes); return p; },
  };
  return { sink, received, states, dir };
}

// 等到就走，放宽只影响真失败时多等。
export async function until(cond: () => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}
