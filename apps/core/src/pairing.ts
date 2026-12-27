import { createHash, randomBytes, randomInt } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 看板的主机名放在这里：命令行（chat、open）要用它拼地址，不该为一个常量加载整个看板。
export const BOARD_HOST = 'yuan.localhost';
export const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
type PairCode = { hash: string; expires_at: string };
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
export function normalizeCode(code: string): string { return code.toUpperCase().replace(/[-\s]/g, ''); }
export function ensureSecretsDir(dataDir: string): void {
  const dir = join(dataDir, 'secrets');
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) throw new Error('secrets 目录不安全');
}
export function createPairCode(dataDir: string, now = Date.now()): { code: string; expiresAt: string } {
  ensureSecretsDir(dataDir);
  const raw = Array.from({ length: 10 }, () => alphabet[randomInt(alphabet.length)]).join('');
  const code = `${raw.slice(0, 5)}-${raw.slice(5)}`;
  const expiresAt = new Date(now + PAIR_CODE_TTL_MS).toISOString();
  const temp = join(dataDir, 'secrets', `pair-code.${randomBytes(16).toString('hex')}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify({ hash: createHash('sha256').update(normalizeCode(code)).digest('hex'), expires_at: expiresAt }), { mode: 0o600, flag: 'wx' });
    renameSync(temp, join(dataDir, 'secrets/pair-code.json'));
  } catch (error) {
    try { unlinkSync(temp); } catch (cleanup) { if (!missing(cleanup)) throw cleanup; }
    throw error;
  }
  return { code, expiresAt };
}
export function clearPairCode(dataDir: string): void {
  try { unlinkSync(join(dataDir, 'secrets/pair-code.json')); } catch (error) { if (!missing(error)) throw error; }
}
export function readPairCode(dataDir: string): PairCode | undefined {
  ensureSecretsDir(dataDir);
  const file = join(dataDir, 'secrets/pair-code.json');
  let fd: number | undefined;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) throw new Error('配对文件不安全');
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    if (opened.ino !== stat.ino || opened.dev !== stat.dev || !opened.isFile() || opened.uid !== process.getuid?.() || (opened.mode & 0o7777) !== 0o600) throw new Error('配对文件不安全');
    const value: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    if (!value || typeof value !== 'object' || !('hash' in value) || typeof value.hash !== 'string' || !/^[a-f0-9]{64}$/.test(value.hash)
      || !('expires_at' in value) || typeof value.expires_at !== 'string' || !Number.isFinite(Date.parse(value.expires_at))) throw new Error('配对文件无效');
    return { hash: value.hash, expires_at: value.expires_at };
  } catch (error) {
    if (missing(error)) return undefined;
    clearPairCode(dataDir); return undefined;
  } finally { if (fd !== undefined) closeSync(fd); }
}
