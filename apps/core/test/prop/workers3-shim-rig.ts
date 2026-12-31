// 垫片用真 /bin/sh 跑；被放过的命令落到假命令上，记下参数和标准输入。
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { platform } from '../../src/platform/index.ts';
import { scriptCommand } from '../helpers.ts';

export const NAMES = ['git', 'gh', 'npm', 'pnpm', 'yarn', 'npx', 'vercel', 'wrangler', ...platform.shell.vaultTools, 'ssh', 'scp', 'sftp', 'rsync'];
export function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'yuan-w3-')); afterAll(() => rmSync(d, { recursive: true, force: true }));
  return d;
}
/** bare：垫片脚本自己要用的几样系统工具，别的一概没有；fake：再加上每个受管命令的假货。 */
export function boxes(d: string): { bare: string; fake: string } {
  const bare = join(d, 'bare'); const fake = join(d, 'fake'); mkdirSync(bare); mkdirSync(fake);
  for (const [name, at] of [['sed', '/usr/bin/sed'], ['tr', '/usr/bin/tr'], ['cat', '/bin/cat'], ['grep', '/usr/bin/grep'], ['readlink', '/usr/bin/readlink']] as const) {
    // Windows 上建软链要提权，改成一层转手的脚本。
    if (platform.info.os === 'windows') writeFileSync(join(bare, name), `#!/bin/sh\nexec /usr/bin/${name} "$@"\n`);
    else symlinkSync(at, join(bare, name));
  }
  for (const name of NAMES) {
    writeFileSync(join(fake, name), '#!/bin/sh\n# 问远端的那几条照没有仓库回失败，和真 git 一样。\ncase "${0##*/} $*" in "git "*symbolic-ref*|"git config"*|"git remote get-url"*) exit 1 ;; esac\nif [ -n "${RAN-}" ]; then printf \'%s\\n\' "${0##*/} $*" >> "$RAN"; fi\nif [ "${1-}" = -i ] && [ -n "${IN-}" ]; then cat >> "$IN"; fi\n');
    chmodSync(join(fake, name), 0o755);
  }
  return { bare, fake };
}
export type Out = { status: number | null; stderr: string };
export function sh(file: string, args: string[], env: Record<string, string>, o: { cwd?: string; input?: string } = {}): Promise<Out> {
  return new Promise((resolve, reject) => {
    const child = spawn(...scriptCommand(file, args), { env, cwd: o.cwd, stdio: ['pipe', 'ignore', 'pipe'], timeout: 20_000, killSignal: 'SIGKILL' });
    let stderr = ''; child.stderr.on('data', (c: Buffer) => { stderr += c.toString(); });
    child.on('error', reject); child.on('close', (status) => resolve({ status, stderr }));
    // 垫片不看标准输入就退的话，这里会写到关了的管道上；结果看退出码。
    child.stdin.on('error', () => {});
    child.stdin.end(o.input ?? '');
  });
}
export async function pooled<T>(items: readonly T[], run: (item: T, i: number) => Promise<void>, width = 6): Promise<number> {
  let next = 0;
  await Promise.all(Array.from({ length: width }, async () => { while (next < items.length) { const i = next++; await run(items[i] as T, i); } }));
  return next;
}
