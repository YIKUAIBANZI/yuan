import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { expect, it } from 'vitest';
import { platform } from '../../src/platform/index.ts';
import { expandHome, shellPath, showPath, slashed, within } from '../../src/platform/paths.ts';
import { pack } from '../helpers.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'yuan-files-'));

it.each(['tgz', 'zip'])('unpack 解开 %s 包，里面的子目录和中文名都在', async (kind) => {
  const d = temp(); const src = join(d, 'src'); const out = join(d, 'out');
  mkdirSync(join(src, '子目录'), { recursive: true }); mkdirSync(out);
  writeFileSync(join(src, '子目录', 'a.txt'), '内容');
  pack(src, join(d, `a.${kind}`));
  await platform.files.unpack(join(d, `a.${kind}`), out);
  expect(readFileSync(join(out, '子目录', 'a.txt'), 'utf8')).toBe('内容');
});

it('rename 把整个目录改名', () => {
  const d = temp(); mkdirSync(join(d, 'from')); writeFileSync(join(d, 'from', 'a'), '1');
  platform.files.rename(join(d, 'from'), join(d, 'to'));
  expect(existsSync(join(d, 'from'))).toBe(false);
  expect(readFileSync(join(d, 'to', 'a'), 'utf8')).toBe('1');
});

it('本机通道：一头听一头连；清掉以后同一个名字能再听', async () => {
  const path = platform.ipc.path(temp(), 'echo');
  for (const word of ['第一次', '第二次']) {
    platform.ipc.clear(path);
    const server = createServer((socket) => { socket.once('data', (data) => { socket.end(`收到${data.toString()}`); }); });
    await new Promise<void>((done) => { server.listen(path, done); });
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(path, () => { socket.write(word); }); let got = '';
      socket.setEncoding('utf8').on('data', (chunk: string) => { got += chunk; }).on('end', () => { resolve(got); }).on('error', reject);
    });
    expect(reply).toBe(`收到${word}`);
    await new Promise((done) => server.close(done));
  }
});

it('showPath 把家目录写成 ~、一律正斜杠；expandHome 换回来', () => {
  const home = homedir(); const file = join(home, '桌面', 'a b.txt');
  expect(showPath(file, home)).toBe('~/桌面/a b.txt');
  expect(showPath(home, home)).toBe('~');
  expect(showPath(`${home}x`, home)).toBe(slashed(`${home}x`));
  expect(expandHome('~/桌面/a b.txt', home)).toBe(file);
  expect(expandHome('~', home)).toBe(home);
  expect(expandHome('a/~/b', home)).toBe('a/~/b');
});

it('within 认目录本身和下面的，不认同前缀的兄弟目录和上一层', () => {
  const root = temp();
  expect(within(root, root)).toBe(true);
  expect(within(join(root, 'a', 'b'), root)).toBe(true);
  expect(within(`${root}x`, root)).toBe(false);
  expect(within(join(root, '..'), root)).toBe(false);
  expect(within(`${root}${sep}..hidden`, root)).toBe(true);
});

it.skipIf(platform.info.os !== 'windows')('Windows 上不分大小写，~\\ 也认', () => {
  const root = temp();
  expect(within(join(root.toUpperCase(), 'a'), root.toLowerCase())).toBe(true);
  expect(expandHome('~\\a', 'C:\\Users\\x')).toBe('C:\\Users\\x\\a');
});

it.skipIf(platform.info.os !== 'windows')('shellPath：/tmp 是临时目录；用 .. 走出去的不算，没走出去的 .. 留着给后面照真目录走', () => {
  const at = 'C:\\T';
  expect(shellPath('/tmp', at)).toBe(at);
  expect(shellPath('/tmp/a/b', at)).toBe('C:\\T\\a\\b');
  expect(shellPath('/tmp/a/../b', at)).toBe('C:\\T\\a\\..\\b');
  for (const out of ['/tmp/..', '/tmp/../T/x', '/tmp/a/../../T/x']) expect(shellPath(out, at), out).not.toContain(at);
  expect(shellPath('/c/Users', at)).toBe('C:/Users');
});
