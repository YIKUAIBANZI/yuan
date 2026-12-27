// 看板先占位要的宽高：四种图都从文件头里读，读不出来就没有。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { imageSize } from '../src/agent/image-size.ts';
import { inboundFiles, recordFiles } from '../src/agent/attachments.ts';
import { attachFile, filesFor } from '../src/agent/turns.ts';
import { Ledger } from '../src/ledger/db.ts';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'yuan-image-size-')); });
afterAll(() => { rmSync(dir, { recursive: true }); });
const put = (name: string, ...parts: (string | number[] | Buffer)[]) => {
  const path = join(dir, name);
  writeFileSync(path, Buffer.concat(parts.map((p) => typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));
  return path;
};
const u16 = (n: number) => [n >> 8, n & 255];
const PNG = (w: number, h: number) => ['\x89PNG\r\n\x1a\n\0\0\0\rIHDR', [0, 0, ...u16(w), 0, 0, ...u16(h), 8, 2, 0, 0, 0]] satisfies (string | number[])[];
/** 一段 JPEG：标记、长度、内容。 */
const seg = (kind: number, body: number[]) => [0xff, kind, ...u16(body.length + 2), ...body];
const frame = (w: number, h: number, kind = 0xc0) => seg(kind, [8, ...u16(h), ...u16(w), 3]);
const exif = (orientation: number) => seg(0xe1, [...Buffer.from('Exif\0\0MM\0*'), 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, ...u16(orientation), 0, 0]);

it('PNG、GIF、WebP 三种写法都读得出宽高', () => {
  expect(imageSize(put('a.png', ...PNG(1600, 900)))).toEqual({ width: 1600, height: 900 });
  expect(imageSize(put('a.gif', 'GIF89a', [0x40, 1, 0xf0, 0]))).toEqual({ width: 320, height: 240 });
  expect(imageSize(put('lossy.webp', 'RIFF\0\0\0\0WEBPVP8 ', new Array<number>(10).fill(0), [0x40, 1, 0xf0, 0]))).toEqual({ width: 320, height: 240 });
  // 无损：14 位宽减一，接着 14 位高减一。
  const bits = Buffer.alloc(9); bits.writeUInt32LE(((240 - 1) << 14 | (320 - 1)) >>> 0, 0);
  expect(imageSize(put('lossless.webp', 'RIFF\0\0\0\0WEBPVP8L', [0, 0, 0, 0, 0x2f], bits))).toEqual({ width: 320, height: 240 });
  expect(imageSize(put('wide.webp', 'RIFF\0\0\0\0WEBPVP8X', [0, 0, 0, 0, 0, 0, 0, 0], [0x3f, 1, 0, 0xef, 0, 0]))).toEqual({ width: 320, height: 240 });
});

it('JPEG 跳过前面的段找到宽高；竖着拍的按转过来之后的算', () => {
  expect(imageSize(put('plain.jpg', [0xff, 0xd8], seg(0xe0, [1, 2, 3]), seg(0xc4, [9, 9, 9, 9, 9, 9]), frame(1200, 800, 0xc2)))).toEqual({ width: 1200, height: 800 });
  expect(imageSize(put('up.JPEG', [0xff, 0xd8], exif(1), frame(1200, 800)))).toEqual({ width: 1200, height: 800 });
  expect(imageSize(put('phone.jpg', [0xff, 0xd8], exif(6), frame(1200, 800)))).toEqual({ width: 800, height: 1200 });
});

it('不是图、不在了、坏了的都没有尺寸，不报错', () => {
  expect(imageSize(put('说明.md', '# 字'))).toBeNull();
  expect(imageSize(join(dir, '没有.png'))).toBeNull();
  expect(imageSize(put('断.png', '\x89PNG\r\n'))).toBeNull();
  expect(imageSize(put('断.jpg', [0xff, 0xd8], exif(1)))).toBeNull();
  expect(imageSize(put('假.png', 'not really a png file at all'))).toBeNull();
});

it('主人发来的、元发出去的图，附件信息里带着宽高；别的文件不带', () => {
  const data = mkdtempSync(join(tmpdir(), 'yuan-image-ledger-'));
  const ledger = new Ledger(data);
  const [image, note] = [put('截图.png', ...PNG(1600, 900)), put('便条.txt', '字')];
  const at = new Date().toISOString();
  ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,body,created_at) VALUES ('in-1','user','thr-main','看图',?)").run(at);
  recordFiles(ledger, 'in-1', [image, note], at);
  expect(inboundFiles(ledger, 'in-1').map((f) => [f.name, f.width, f.height])).toEqual([['截图.png', 1600, 900], ['便条.txt', undefined, undefined]]);
  expect(attachFile(ledger, 'turn-1', image, at)).toMatchObject({ width: 1600, height: 900 });
  expect(filesFor(ledger, ['turn-1'])['turn-1']).toMatchObject([{ name: '截图.png', width: 1600, height: 900 }]);
  ledger.close(); rmSync(data, { recursive: true });
});
