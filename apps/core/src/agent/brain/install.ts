// 登记处只给安装包（distribution.binary）的 agent：点「添加」时现下现装到 <dir>/<登记处 id>/<版本>/。
// 下载边下边核 sha256，对不上不装；先装进同级临时目录，全成了才改名成最终目录，不留半截。
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

export type AgentPackage = { archive: string; sha256: string; cmd: string };
type Failure = '下载不了' | '校验值对不上' | '包里没有它的可执行文件';
export class InstallError extends Error {
  readonly reason: Failure;
  constructor(reason: Failure) { super(reason); this.reason = reason; }
}
export type AgentInstaller = {
  /** 装好回可执行文件的绝对路径。 */
  install(id: string, version: string, pkg: AgentPackage): Promise<string>;
  /** 删掉这家装过的所有版本。 */
  remove(id: string): Promise<void>;
  /** 只留这个版本，这家别的版本目录删掉。 */
  keepOnly(id: string, version: string): Promise<void>;
};

const run = promisify(execFile);
// gzip、bzip2、xz、zip、zstd：macOS 的 bsdtar 都认。都不是就当裸的可执行文件。
const MAGIC = [[0x1f, 0x8b], [0x42, 0x5a, 0x68], [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], [0x50, 0x4b, 0x03, 0x04], [0x28, 0xb5, 0x2f, 0xfd]];
async function isArchive(file: string): Promise<boolean> {
  const handle = await open(file);
  const head = Buffer.alloc(6);
  await handle.read(head, 0, 6, 0).finally(() => handle.close());
  return MAGIC.some((m) => m.every((b, i) => head[i] === b));
}
const inside = (dir: string, path: string) => { const rel = relative(dir, path); return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel); };

export function agentInstaller(o: { dir: string; download: (url: string) => Promise<Response> }): AgentInstaller {
  /** 下到 file，回算出来的 sha256。连不上、非 2xx、半路断了都是下载不了。 */
  const fetchTo = async (url: string, file: string): Promise<string> => {
    const r = await o.download(url).catch(() => { throw new InstallError('下载不了'); });
    const body = r.ok ? r.body : null;
    if (!body) throw new InstallError('下载不了');
    const hash = createHash('sha256');
    await pipeline(async function* () { for await (const chunk of body) { hash.update(chunk); yield chunk; } }, createWriteStream(file))
      .catch(() => { throw new InstallError('下载不了'); });
    return hash.digest('hex');
  };

  return {
    install: async (id, version, pkg) => {
      const home = join(o.dir, id);
      await mkdir(home, { recursive: true });
      const tag = randomBytes(4).toString('hex');
      const file = join(home, `.${tag}.download`);
      const temp = join(home, `.${version}-${tag}`);
      const final = join(home, version);
      try {
        if ((await fetchTo(pkg.archive, file)) !== pkg.sha256.toLowerCase()) throw new InstallError('校验值对不上');
        await mkdir(temp);
        const exe = resolve(temp, pkg.cmd);
        if (!inside(temp, exe)) throw new InstallError('包里没有它的可执行文件');
        if (await isArchive(file)) await run('/usr/bin/tar', ['-xf', file, '-C', temp]);
        else { await mkdir(dirname(exe), { recursive: true }); await rename(file, exe); }
        // 包里的 cmd 可能是链接：顺着链接走到的那个文件也得在包里。
        const real = await realpath(exe).catch(() => undefined);
        const s = real && inside(await realpath(temp), real) ? await stat(real) : undefined;
        if (!s?.isFile()) throw new InstallError('包里没有它的可执行文件');
        await chmod(real as string, (s.mode & 0o7777) | 0o111);
        await rm(final, { recursive: true, force: true });
        await rename(temp, final);
        return join(final, relative(temp, exe));
      } finally {
        await rm(file, { force: true });
        await rm(temp, { recursive: true, force: true });
      }
    },
    remove: async (id) => { await rm(join(o.dir, id), { recursive: true, force: true }); },
    keepOnly: async (id, version) => {
      const home = join(o.dir, id);
      const names = await readdir(home);
      await Promise.all(names.filter((n) => n !== version && !n.startsWith('.')).map((n) => rm(join(home, n), { recursive: true, force: true })));
    },
  };
}
