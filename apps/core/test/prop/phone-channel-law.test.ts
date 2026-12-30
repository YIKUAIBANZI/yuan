import { createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { newHello, Sealer } from '../../src/phone/channel.ts';
import { present } from '../helpers.ts';
import { forAll } from './kit.ts';

const at1 = (frames: Buffer[], i: number) => present(frames[i]);
const secret = randomBytes(32);
const pair = (ph = newHello(), hh = newHello()) => ({ ph, hh, host: new Sealer(secret, ph, hh, 'host'), phone: new Sealer(secret, ph, hh, 'phone') });

/** 照协议自己解：第 n 帧用第 n 号。 */
function openAt(hello: Buffer, info: string, n: number, frame: Buffer): unknown {
  const d = createDecipheriv('aes-256-gcm', Buffer.from(hkdfSync('sha256', secret, hello, info, 32)), Buffer.from(n.toString(16).padStart(24, '0'), 'hex'), { authTagLength: 16 });
  d.setAuthTag(frame.subarray(-16));
  return JSON.parse(Buffer.concat([d.update(frame.subarray(0, -16)), d.final()]).subarray(1).toString()) as unknown;
}

it('两个方向各自从零连着数序号，换一次握手密钥就换', async () => {
  let frames = 0;
  await forAll((d) => d.list(() => d.bool(), 1, 30), (dirs) => {
    const { ph, hh, host, phone } = pair(); const hello = Buffer.concat([ph, hh]);
    const count = [0, 0];
    for (const up of dirs) {
      const dir = up ? 0 : 1; const n = count[dir] ?? 0; count[dir] = n + 1;
      const frame = (up ? phone : host).seal({ n }); frames++;
      expect(openAt(hello, up ? 'yuan-to-host' : 'yuan-to-phone', n, frame)).toEqual({ n });
      expect((up ? host : phone).open(frame)).toEqual({ n });
    }
    const other = pair().host.seal({ n: 0 });
    expect(() => openAt(hello, 'yuan-to-phone', 0, other)).toThrow();
  });
  expect(frames).toBeGreaterThan(1000);
});

it('丢帧、重放、乱序、改一位都在当场解不开，之前的原样到齐', async () => {
  const seen = { 丢: 0, 重放: 0, 乱序: 0, 改: 0, 全到: 0 };
  await forAll((d) => ({ total: d.int(2, 10), at: d.int(0, 9), fault: d.pick(['丢', '重放', '乱序', '改', '全到'] as const), byte: d.int(0, 1000), big: d.bool() }), ({ total, at, fault, byte, big }) => {
    const { host, phone } = pair();
    const sent = Array.from({ length: total }, (_, n) => ({ n, pad: big ? 'x'.repeat(2000) : '' }));
    const frames = sent.map((m) => phone.seal(m));
    const i = fault === '乱序' ? at % (total - 1) : fault === '丢' ? at % (total - 1) : at % total;
    if (fault === '丢') frames.splice(i, 1);
    if (fault === '重放') frames.splice(i + 1, 0, at1(frames, i));
    if (fault === '乱序') frames.splice(i, 2, at1(frames, i + 1), at1(frames, i));
    if (fault === '改') { const f = Buffer.from(at1(frames, i)); f.writeUInt8(f.readUInt8(byte % f.length) ^ 1, byte % f.length); frames[i] = f; }
    const got: unknown[] = []; let broke = false;
    for (const frame of frames) { try { got.push(host.open(frame)); } catch { broke = true; break; } }
    seen[fault]++;
    expect(broke).toBe(fault !== '全到');
    expect(got).toEqual(sent.slice(0, fault === '全到' ? total : fault === '重放' ? i + 1 : i));
  }, { runs: 600 });
  for (const n of Object.values(seen)) expect(n).toBeGreaterThan(50);
});
