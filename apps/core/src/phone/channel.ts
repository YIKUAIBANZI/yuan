// 手机和 Mac 之间的加密。两头各有同一把 32 字节的密钥（扫码那一下给的），中继没有。
// 每次接上各出 32 字节随机数，两个方向各算一把会话密钥；帧按顺序数着加密，重放、丢帧、改过的都解不开。
// Swift 那份在 apps/ios/YuanKit/Sources/YuanKit/Relay.swift，改这边要一起改。
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const derive = (secret: Buffer, salt: Buffer, info: string) => Buffer.from(hkdfSync('sha256', secret, salt, info, 32));
/** 房间号由密钥算出来：知道房间号只能往里塞东西，解不开。 */
export const roomOf = (secret: Buffer): string => derive(secret, Buffer.alloc(0), 'yuan-room').toString('base64url');
export const newSecret = (): Buffer => randomBytes(32);
export const newHello = (): Buffer => randomBytes(32);

const TAG = 16;
// 明文头一个字节说压没压。首屏一两兆，压完剩三成；几句话的不值得压。
const PLAIN = 0; const DEFLATED = 1; const WORTH = 1024;
/** 解开后的上限，和中继一帧的上限一样。 */
const MAX_PLAIN = 72 * 1024 * 1024;
const nonce = (n: number) => { const b = Buffer.alloc(12); b.writeBigUInt64BE(BigInt(n), 4); return b; };

export class Sealer {
  private readonly out: Buffer; private readonly in: Buffer;
  private sent = 0; private got = 0;
  constructor(secret: Buffer, phoneHello: Buffer, hostHello: Buffer, side: 'host' | 'phone') {
    const salt = Buffer.concat([phoneHello, hostHello]);
    const toHost = derive(secret, salt, 'yuan-to-host'); const toPhone = derive(secret, salt, 'yuan-to-phone');
    [this.out, this.in] = side === 'host' ? [toPhone, toHost] : [toHost, toPhone];
  }
  seal(message: object): Buffer {
    const c = createCipheriv('aes-256-gcm', this.out, nonce(this.sent++));
    const text = Buffer.from(JSON.stringify(message)); const small = text.length < WORTH;
    return Buffer.concat([c.update(Buffer.of(small ? PLAIN : DEFLATED)), c.update(small ? text : deflateRawSync(text)), c.final(), c.getAuthTag()]);
  }
  /** 解不开就抛：调用方断开重来。 */
  open(frame: Buffer): unknown {
    const d = createDecipheriv('aes-256-gcm', this.in, nonce(this.got++), { authTagLength: TAG });
    d.setAuthTag(frame.subarray(frame.length - TAG));
    const plain = Buffer.concat([d.update(frame.subarray(0, frame.length - TAG)), d.final()]); const rest = plain.subarray(1);
    return JSON.parse((plain[0] === DEFLATED ? inflateRawSync(rest, { maxOutputLength: MAX_PLAIN }) : rest).toString('utf8')) as unknown;
  }
}
