// 图片多大：只读文件头，看板据此先把位置占好。画不出来的、认不出的一律没有尺寸，看板照旧等图自己撑开。
import { closeSync, openSync, readSync } from 'node:fs';
import { extname } from 'node:path';

export type ImageSize = { width: number; height: number };
/** 从 at 起读 n 个字节；不够就抛，等于这不是一张完整的图。 */
type Reader = (at: number, n: number) => Buffer;

const png = (read: Reader): ImageSize | null => {
  const head = read(0, 24);
  return head.toString('latin1', 1, 4) === 'PNG' ? { width: head.readUInt32BE(16), height: head.readUInt32BE(20) } : null;
};

const gif = (read: Reader): ImageSize | null => {
  const head = read(0, 10);
  return head.toString('latin1', 0, 3) === 'GIF' ? { width: head.readUInt16LE(6), height: head.readUInt16LE(8) } : null;
};

const webp = (read: Reader): ImageSize | null => {
  const head = read(0, 30);
  if (head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WEBP') return null;
  const kind = head.toString('latin1', 12, 16);
  if (kind === 'VP8 ') return { width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff };
  if (kind === 'VP8X') return { width: head.readUIntLE(24, 3) + 1, height: head.readUIntLE(27, 3) + 1 };
  if (kind !== 'VP8L') return null;
  const bits = head.readUInt32LE(21);
  return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
};

const jpeg = (read: Reader): ImageSize | null => {
  if (read(0, 2).readUInt16BE(0) !== 0xffd8) return null;
  let sideways = false;
  // 一段一段往后跳，直到写着宽高的那一段。
  for (let at = 2; ;) {
    const [mark, kind] = read(at, 2) as unknown as [number, number];
    if (mark !== 0xff) return null;
    // 段前的填充字节。
    if (kind === 0xff) { at += 1; continue; }
    const length = read(at + 2, 2).readUInt16BE(0);
    if (kind === 0xe1) sideways ||= turned(read(at + 4, length - 2));
    // C0–CF 里 C4、C8、CC 不是帧头。
    if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) {
      const frame = read(at + 5, 4);
      const [height, width] = [frame.readUInt16BE(0), frame.readUInt16BE(2)];
      return sideways ? { width: height, height: width } : { width, height };
    }
    at += 2 + length;
  }
};

/** 竖着拍的照片存的是横的，靠 EXIF 里的方向（5–8）转过来；浏览器画的是转过之后的。 */
function turned(exif: Buffer): boolean {
  if (exif.toString('latin1', 0, 4) !== 'Exif') return false;
  const tiff = exif.subarray(6);
  const little = tiff.toString('latin1', 0, 2) === 'II';
  const u16 = (at: number) => little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at);
  const ifd = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  for (let i = 0; i < u16(ifd); i++) if (u16(ifd + 2 + i * 12) === 0x0112) return u16(ifd + 10 + i * 12) >= 5;
  return false;
}

const READERS: Record<string, (read: Reader) => ImageSize | null> = { '.png': png, '.jpg': jpeg, '.jpeg': jpeg, '.gif': gif, '.webp': webp };

export function imageSize(path: string): ImageSize | null {
  const measure = READERS[extname(path).toLowerCase()];
  if (!measure) return null;
  let fd: number | null = null;
  // 文件不在了、没权限读、头是坏的：都只是没有尺寸，不能让整页消息读不出来。
  try {
    const file = fd = openSync(path, 'r');
    const size = measure((at, n) => {
      const buf = Buffer.alloc(n);
      if (readSync(file, buf, 0, n, at) < n) throw new RangeError('文件头不完整');
      return buf;
    });
    return size && size.width > 0 && size.height > 0 ? size : null;
  } catch { return null; } finally { if (fd !== null) closeSync(fd); }
}
