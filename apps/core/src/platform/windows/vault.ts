import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { VaultPort } from '../types.ts';
import { powershell } from './host.ts';
import { ipc } from './ipc.ts';

// 一个 JSON 文件：key 是主密钥，用当前 Windows 账号的 DPAPI 封着；items 每条单独用主密钥加密。
type Saved = { v: 1; key?: string; items: Record<string, string> };

/** DPAPI：只有同一台机器上的同一个 Windows 账号解得开。进出都走标准输入输出，不进命令行。 */
const dpapi = async (op: 'Protect' | 'Unprotect', bytes: Buffer): Promise<Buffer> => Buffer.from(await powershell(
  `Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${op}([Convert]::FromBase64String($stdin), $null, 'CurrentUser'))`,
  { input: bytes.toString('base64') }), 'base64');

const name = (service: string, account: string) => `${service}/${account}`;
const aad = (service: string, account: string) => Buffer.from(`${service}\0${account}`);
function seal(key: Buffer, service: string, account: string, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(aad(service, account));
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}
function unseal(key: Buffer, service: string, account: string, sealed: string): string {
  const all = Buffer.from(sealed, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, all.subarray(0, 12)).setAAD(aad(service, account)).setAuthTag(all.subarray(12, 28));
  return Buffer.concat([decipher.update(all.subarray(28)), decipher.final()]).toString('utf8');
}

/** 一次只让一个进程改这个文件。占着一条命名管道当锁：进程死了系统自己收走，不会留下死锁。 */
async function alone<T>(file: string, work: () => Promise<T>): Promise<T> {
  const server = createServer();
  const taken = () => new Promise<boolean>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => { if (error.code === 'EADDRINUSE') resolve(false); else reject(error); });
    server.listen(ipc.path(file, 'lock'), () => { resolve(true); });
  });
  while (!await taken()) { server.removeAllListeners(); await sleep(20); }
  try { return await work(); } finally { await new Promise((done) => server.close(done)); }
}

const defaultFile = () => join(process.env.LOCALAPPDATA as string, 'Yuan', 'vault.json');

/** file 只有测试给。 */
export function windowsVault(file: () => string = defaultFile): VaultPort & { has(service: string, account: string): boolean } {
  let opened: { blob: string; key: Promise<Buffer> } | undefined;
  // 解一次要起一趟 PowerShell，一个进程里只解一回；没解开的不记，下次再试。
  function unlock(blob: string): Promise<Buffer> {
    if (opened?.blob === blob) return opened.key;
    const mine = { blob, key: dpapi('Unprotect', Buffer.from(blob, 'base64')).catch((error: unknown) => {
      if (opened === mine) opened = undefined;
      throw new Error(`密钥库解不开，换过 Windows 账号或重装过系统就会这样；把 ${file()} 挪走再重新存一遍密钥。系统说：${(error as Error).message.split('\n')[0]?.trim()}`);
    }) };
    opened = mine;
    return mine.key;
  }
  function load(): Saved {
    let text: string;
    try { text = readFileSync(file(), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { v: 1, items: {} }; throw error; }
    return JSON.parse(text) as Saved;
  }
  async function save(saved: Saved): Promise<void> {
    mkdirSync(dirname(file()), { recursive: true });
    const temp = `${file()}.${process.pid}`;
    writeFileSync(temp, JSON.stringify(saved, null, 1), { flush: true });
    // 别的进程或杀毒正读着它的那一下，改名会报 EPERM，等一等就好。
    for (let left = 50; ; left--) {
      try { renameSync(temp, file()); return; }
      catch (error) { if (!left || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
      await sleep(20);
    }
  }
  const newKey = async () => (await dpapi('Protect', randomBytes(32))).toString('base64');

  const open = async (service: string, account: string): Promise<string | undefined> => {
    const saved = load();
    const sealed = saved.items[name(service, account)];
    return sealed === undefined ? undefined : unseal(await unlock(saved.key as string), service, account, sealed);
  };
  const items: VaultPort['long'] = {
    read: (service, account) => open(service, account).catch((error: unknown) => {
      console.error('[vault]', name(service, account), (error as Error).message);
      return undefined;
    }),
    write: (service, account, value) => alone(file(), async () => {
      const saved = load();
      saved.key ??= await newKey();
      saved.items[name(service, account)] = seal(await unlock(saved.key), service, account, value);
      await save(saved);
      if ((await open(service, account)) !== value) throw new Error('密钥库没存上');
    }),
    remove: (service, account) => alone(file(), async () => {
      const saved = load();
      if (saved.items[name(service, account)] === undefined) return;
      Reflect.deleteProperty(saved.items, name(service, account));
      await save(saved);
    }),
  };
  return {
    ...items, long: items,
    has: (service, account) => load().items[name(service, account)] !== undefined,
    async ask(service, account) {
      const value = (await readHidden(`输入 ${account}（不会显示）：`))?.trim();
      if (!value) { console.error('没有输入，什么都没存。'); return 1; }
      await items.write(service, account, value, process.env);
      return 0;
    },
  };
}

/** 从终端读一行，不回显；按 Ctrl+C 回 undefined。接着管道时就读到第一行。 */
function readHidden(prompt: string): Promise<string | undefined> {
  const { stdin, stderr } = process;
  stderr.write(prompt);
  return new Promise((resolve) => {
    let line = '';
    const done = (value: string | undefined) => {
      stdin.removeAllListeners('data').removeAllListeners('end');
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
      stderr.write('\n');
      resolve(value);
    };
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk) => {
      for (const ch of String(chunk)) {
        if (ch === '\r' || ch === '\n') return done(line);
        if (ch === '\x03') return done(undefined);
        line = ch === '\b' || ch === '\x7f' ? line.slice(0, -1) : line + ch;
      }
    });
    stdin.on('end', () => { done(line); });
    stdin.resume();
  });
}
export const vault = windowsVault();
