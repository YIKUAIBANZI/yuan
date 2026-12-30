import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { startMcp } from '../../src/agent/mcp.ts';
import { forAll } from './kit.ts';

async function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-mcp-blank-'));
  mkdirSync(join(dataDir, 'config'));
  const path = join(dataDir, 'config/mcp.yaml');
  const look = async (text: string | undefined) => {
    rmSync(path, { force: true });
    if (text !== undefined) writeFileSync(path, text);
    const logs: object[] = [];
    // 自带的默认关：不起进程也看得见它在不在。
    const hub = await startMcp({ dataDir, env: { HOME: dataDir }, callbackUrl: () => 'http://localhost/cb', log: (e) => logs.push(e), approve: async () => ({ allow: false, reason: '' }),
      catalog: [], builtins: [{ name: 'computer', label: '电脑', command: 'x', args: [], off: true }] });
    const got = { servers: hub.servers(), logs };
    await hub.close();
    return got;
  };
  return look;
}

it('只有空白和注释的 mcp.yaml 和没有这个文件一样：自带的照在，不记配置写坏', async () => {
  const look = await rig();
  const none = await look(undefined);
  expect(none.servers.map((s) => s.name)).toEqual(['computer']);
  let commented = 0;
  await forAll((d) => d.list((x) => x.pick(['', ' ', '\t', '   ']) + (x.bool() ? `#${x.text([' ', 'a', ':', '-', '#', '{', '[', '"', '中', 'servers'], 8)}` : ''), 0, 8).join('\n'), async (text) => {
    if (text.includes('#')) commented++;
    expect(await look(text)).toEqual(none);
  });
  expect(commented).toBeGreaterThan(200);
});

// 现在就坏着：判空行的正则认不得行尾的回车。
it.fails('回车换行的注释文件（"#\\r\\n"）也当作没有这个文件', async () => {
  const look = await rig();
  expect(await look('#\r\n')).toEqual(await look(undefined));
});
