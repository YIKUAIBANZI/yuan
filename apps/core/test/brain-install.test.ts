import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentInstaller, InstallError } from '../src/agent/brain/install.ts';

// 登记处只给安装包的 agent：现下现装到 <目录>/<id>/<版本>/，校验值对不上不装。
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const SCRIPT = '#!/bin/sh\necho hi\n';

/** 在临时目录里打一个小包：里面是 bin/agent 脚本；格式 tgz、zip、bare。 */
function pack(kind: 'tgz' | 'zip' | 'bare', inner = 'bin/agent') {
  const d = mkdtempSync(join(tmpdir(), 'pkg-'));
  if (kind === 'bare') { const b = Buffer.from(SCRIPT); return { bytes: b, sha: sha(b) }; }
  mkdirSync(join(d, 'src', inner, '..'), { recursive: true });
  writeFileSync(join(d, 'src', inner), SCRIPT);
  chmodSync(join(d, 'src', inner), 0o644);
  const out = join(d, `a.${kind}`);
  if (kind === 'tgz') execFileSync('/usr/bin/tar', ['-czf', out, '-C', join(d, 'src'), '.']);
  else execFileSync('zip', ['-qr', out, '.'], { cwd: join(d, 'src') });
  const bytes = readFileSync(out);
  return { bytes, sha: sha(bytes) };
}
const serve = (bytes: Buffer, status = 200) => async () => new Response(status === 200 ? new Uint8Array(bytes) : 'no', { status });
const setup = (download: (url: string) => Promise<Response>) => {
  const dir = join(mkdtempSync(join(tmpdir(), 'yuan-agents-')), 'agents');
  return { dir, inst: agentInstaller({ dir, download }), ls: (id: string) => existsSync(join(dir, id)) ? readdirSync(join(dir, id)) : [] };
};
const pkg = (p: { sha: string }, cmd = './bin/agent') => ({ archive: 'https://example.test/a', sha256: p.sha, cmd });
const runs = (path: string) => { accessSync(path, constants.X_OK); return execFileSync(path).toString(); };

describe('现下现装', () => {
  it.each(['tgz', 'zip'] as const)('%s 包装到 <id>/<版本>/，可执行文件能直接跑', async (kind) => {
    const p = pack(kind);
    const t = setup(serve(p.bytes));
    const path = await t.inst.install('agent-b', '1.0.0', pkg(p));
    expect(path).toBe(join(t.dir, 'agent-b/1.0.0/bin/agent'));
    expect(runs(path)).toBe('hi\n');
    expect(t.ls('agent-b')).toEqual(['1.0.0']);
  });

  it('可执行文件在子目录里（./bin/x）也找得到；校验值大小写都认', async () => {
    const p = pack('tgz', 'bin/x');
    const t = setup(serve(p.bytes));
    const path = await t.inst.install('agent-b', '1.0.0', { ...pkg(p, './bin/x'), sha256: p.sha.toUpperCase() });
    expect(runs(path)).toBe('hi\n');
  });

  it('给的不是压缩包就当裸可执行文件，放到 cmd 的位置并可执行', async () => {
    const p = pack('bare');
    const t = setup(serve(p.bytes));
    const path = await t.inst.install('agent-b', '2.0', pkg(p, './bin/devin'));
    expect(path).toBe(join(t.dir, 'agent-b/2.0/bin/devin'));
    expect(runs(path)).toBe('hi\n');
  });

  it('校验值对不上：不装，什么都不留', async () => {
    const p = pack('tgz');
    const t = setup(serve(p.bytes));
    await expect(t.inst.install('agent-b', '1.0.0', { ...pkg(p), sha256: '0'.repeat(64) })).rejects.toMatchObject({ reason: '校验值对不上' });
    expect(t.ls('agent-b')).toEqual([]);
  });

  it('下载不了（连不上、404）：说下载不了，什么都不留', async () => {
    const p = pack('tgz');
    for (const download of [serve(p.bytes, 404), async () => { throw new Error('断网'); }]) {
      const t = setup(download);
      const err = await t.inst.install('agent-b', '1.0.0', pkg(p)).catch((e) => e);
      expect(err).toBeInstanceOf(InstallError);
      expect(err.reason).toBe('下载不了');
      expect(t.ls('agent-b')).toEqual([]);
    }
  });

  it('包里没有 cmd 指的文件、或它指到包外：说包里没有它的可执行文件，什么都不留', async () => {
    const p = pack('tgz');
    for (const cmd of ['./bin/nope', '../../etc/passwd']) {
      const t = setup(serve(p.bytes));
      await expect(t.inst.install('agent-b', '1.0.0', pkg(p, cmd))).rejects.toMatchObject({ reason: '包里没有它的可执行文件' });
      expect(t.ls('agent-b')).toEqual([]);
    }
  });
});

describe('版本和移除', () => {
  it('keepOnly 只留指定的版本', async () => {
    const p = pack('tgz');
    const t = setup(serve(p.bytes));
    await t.inst.install('agent-b', '1.0.0', pkg(p));
    await t.inst.install('agent-b', '1.1.0', pkg(p));
    await t.inst.install('other', '1.0.0', pkg(p));
    expect(t.ls('agent-b').sort()).toEqual(['1.0.0', '1.1.0']);
    await t.inst.keepOnly('agent-b', '1.1.0');
    expect(t.ls('agent-b')).toEqual(['1.1.0']);
    expect(t.ls('other')).toEqual(['1.0.0']);
  });

  it('remove 把这家的目录删干净，别家不动', async () => {
    const p = pack('tgz');
    const t = setup(serve(p.bytes));
    await t.inst.install('agent-b', '1.0.0', pkg(p));
    await t.inst.install('other', '1.0.0', pkg(p));
    await t.inst.remove('agent-b');
    expect(existsSync(join(t.dir, 'agent-b'))).toBe(false);
    expect(t.ls('other')).toEqual(['1.0.0']);
  });
});
