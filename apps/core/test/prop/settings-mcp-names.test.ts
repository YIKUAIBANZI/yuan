import { expect, it } from 'vitest';
import { parsePaste } from '../../src/settings/mcp-paste.ts';
import { forAll, type Draw } from './kit.ts';

let n = 0;
const secret = () => `zqsecret${++n}qz`;
const IMAGE = ['mcp/notion', 'ghcr.io/github/github-mcp-server', 'acme/tool:1.2', 'redis-mcp'];
const PACKAGE = ['@upstash/context7-mcp', 'airtable-mcp-server', 'mcp-remote', 'server-fetch@latest'];

/** 一条命令行：选项顺序随机，带值的、不带值的混着来，带值的里面藏着密钥。 */
function line(d: Draw, secrets: string[]): string {
  const hide = () => { const s = secret(); secrets.push(s); return s; };
  if (d.bool()) {
    const options = d.list((e) => e.pick([
      () => ['-i'], () => ['--rm'], () => ['--init'], () => ['-it'], () => ['-e', `TOKEN=${hide()}`], () => ['--env', `API_KEY=${hide()}`],
      () => [`--env=KEY=${hide()}`], () => ['-e', `"K=Bearer ${hide()}"`], () => ['-v', '/a:/b'], () => ['--name', 'box'], () => ['--label', `k=${hide()}`], () => ['--network=host'],
    ])(), 0, 6).flat();
    const after = d.bool() ? ['--header', `"Authorization: Bearer ${hide()}"`] : [];
    return ['docker', 'run', ...options, d.pick(IMAGE), ...after].join(' ');
  }
  const env = d.list(() => `TOKEN=${hide()}`, 0, 2);
  const runner = d.pick([['npx'], ['npx', '-y'], ['bunx'], ['uvx'], ['pnpm', 'dlx']]);
  const after = d.list((e) => e.pick([() => ['--header', `"Authorization: Bearer ${hide()}"`], () => ['--api-key', hide()], () => [`--api-key=${hide()}`], () => ['--env', `K=${hide()}`], () => ['--port', '1']])(), 0, 3).flat();
  return [...env, ...runner, d.pick(PACKAGE), ...after].join(' ');
}

it('不管命令怎么排选项，起出来的服务名和标题里都没有环境变量和请求头的值', async () => {
  let parsed = 0; let hidden = 0;
  await forAll((d) => {
    const secrets: string[] = [];
    const lines = d.list((e) => {
      const command = line(e, secrets);
      // 文档里的 mcp add 写法，名字是自己给的。
      return e.int(0, 4) === 0 ? `claude mcp add svc -e A=${(() => { const s = secret(); secrets.push(s); return s; })()} -- ${command}` : command;
    }, 1, 3);
    return { text: lines.join('\n'), secrets, wrap: d.pick(['raw', 'json'] as const) };
  }, ({ text, secrets, wrap }) => {
    let input = text;
    if (wrap === 'json' && !text.includes('\n') && text.startsWith('docker ')) {
      const words = [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? '');
      input = JSON.stringify({ command: words[0], args: words.slice(1) });
    }
    const servers = parsePaste(input, () => false);
    if (typeof servers === 'string') throw new Error(`认不出：${servers}\n${input}`);
    parsed += servers.length; hidden += secrets.length;
    for (const s of servers) for (const value of secrets) expect(`${s.name} ${s.title ?? ''}`.toLowerCase()).not.toContain(value);
  }, { runs: 500 });
  expect(parsed).toBeGreaterThan(600);
  expect(hidden).toBeGreaterThan(800);
});

it('包名前的选项值也不进服务名：收缩到 npx --api-key 密钥 包名', () => {
  const servers = parsePaste('npx --api-key zqsecretqz airtable-mcp-server', () => false);
  expect(typeof servers === 'string' ? '' : servers[0]?.name).not.toContain('zqsecretqz');
  // 不带值的开关、值就是包名的选项，照旧认得出后面的包。
  for (const start of ['npx --yes', 'npx --registry https://r.example --quiet', 'uvx --python 3.12', 'uvx --from', 'npx -y -p', 'pnpm dlx --silent', 'bunx --bun']) {
    const got = parsePaste(`${start} airtable-mcp-server --port 1`, () => false);
    expect(typeof got === 'string' ? got : got[0]?.name, start).toBe('airtable');
  }
});
