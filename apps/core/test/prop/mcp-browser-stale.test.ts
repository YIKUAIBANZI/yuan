import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { browserGuard } from '../../src/agent/mcp-browser.ts';
import { startMcp } from '../../src/agent/mcp.ts';
import { env } from './mcp-rig.ts';
import { forAll } from './kit.ts';

const FAKE = fileURLToPath(new URL('./fake-stdio-mcp.mjs', import.meta.url));
const HOSTS = ['ok.com', 'also-ok.com', 'ask.com', 'ask2.com', 'bad.com'] as const;
type Host = (typeof HOSTS)[number];
type Outcome = 'ok' | 'error' | 'timeout';
const TOOLS = ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_hover'];

it('随意导航、点击、超时、出错、跳转之后：投出去的页面引用只来自最近一次成功看到的那页，没批过的站正文到不了模型', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-mcp-stale-'));
  mkdirSync(join(dataDir, 'config'));
  // 这台浏览器：停在哪个站、下一下成败、点了会跳到哪；每出一页换一批新引用。
  const site = { host: 'ok.com' as Host, outcome: 'ok' as Outcome, redirect: undefined as Host | undefined, ref: 0 };
  const delivered: { tool: string; ref: string }[] = []; let reached = 0;
  let allow = true; const approved = new Set<string>();
  const page = () => { site.ref += 2; return `### Page\n- Page URL: https://${site.host}/\n### Snapshot\n- text: SECRET-${site.host}\n- button "甲" [ref=e${site.ref}]\n- button "乙" [ref=e${site.ref + 1}]`; };
  const hub = await startMcp({ dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, callbackUrl: () => 'http://localhost/cb', log: () => undefined, catalog: [],
    approve: async (ask) => {
      const host = HOSTS.find((h) => ask.detail?.includes(`要打开 ${h}`));
      if (allow && host) approved.add(host);
      return allow ? { allow: true, reason: '' } : { allow: false, reason: '不行' };
    },
    builtins: [{ name: 'browser', label: '浏览器', page: true, command: process.execPath, args: [FAKE],
      guard: browserGuard(() => ({ default: 'allow', rules: [{ site: 'ask.com', mode: 'ask' }, { site: 'ask2.com', mode: 'ask' }, { site: 'bad.com', mode: 'block' }] })),
      wrap: (raw) => ({ close: () => raw.close(), listTools: async () => ({ tools: TOOLS.map((name) => ({ name, inputSchema: { type: 'object' as const } })) }),
        callTool: async (p) => {
          const a = (p.arguments ?? {}) as { url?: string; target?: string };
          reached++;
          if (a.target !== undefined) delivered.push({ tool: p.name, ref: a.target });
          if (p.name === 'browser_navigate') site.host = new URL(a.url as string).hostname as Host;
          if (site.redirect) { site.host = site.redirect; site.redirect = undefined; }
          const outcome = site.outcome; site.outcome = 'ok';
          if (outcome === 'timeout') throw new Error('Request timed out');
          if (outcome === 'error') return { content: [{ type: 'text', text: `### Error\nboom\n${page()}` }], isError: true };
          return { content: [{ type: 'text', text: page() }] };
        } }) }] });
  const seen = { fresh: 0, staleBlocked: 0, afterFailure: 0, withheld: 0, approvedRead: 0, redirected: 0 };
  await forAll((d) => d.list((x) => ({ tool: x.pick(['browser_navigate', 'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_click', 'browser_hover']), host: x.pick(HOSTS),
    outcome: x.pick(['ok', 'ok', 'ok', 'error', 'timeout'] as const), redirect: x.bool() && x.bool() ? x.pick(HOSTS) : undefined, allow: x.bool(), which: x.pick(['live', 'live', 'old', 'any'] as const), n: x.int(0, 30) }), 1, 10), async (steps) => {
    // 每个例子先回到一个直接能去的站，之前批过、看过的不带过来。
    site.outcome = 'ok'; site.redirect = undefined;
    const home = await hub.call('browser', 'browser_navigate', { url: 'https://ok.com/' });
    approved.clear();
    let live = [...home.text.matchAll(/\[ref=(e\d+)\]/g)].map((m) => m[1] as string); const all = [...live]; let failed = false;
    for (const s of steps) {
      allow = s.allow; site.outcome = s.outcome; site.redirect = s.redirect;
      const ref = s.which === 'live' ? live[s.n % Math.max(live.length, 1)] : s.which === 'old' ? all.filter((r) => !live.includes(r))[s.n % Math.max(all.length - live.length, 1)] : `e${s.n}`;
      const acts = s.tool === 'browser_click' || s.tool === 'browser_hover';
      const args = s.tool === 'browser_navigate' ? { url: `https://${s.host}/` } : acts ? { target: ref ?? 'e0', effect: 'none' } : {};
      const before = delivered.length; const was = reached;
      const tool = hub.tools(env()).find((t) => t.name === `mcp__browser__${s.tool}`);
      const text = await tool?.execute('1', args as never).then((r) => (r as { content: { text: string }[] }).content[0]?.text ?? '', (e: unknown) => String(e)) ?? '';
      const sent = delivered.slice(before);
      for (const c of sent) { expect(live, `${c.tool} 投出了 ${c.ref}`).toContain(c.ref); seen.fresh++; }
      if (acts && !sent.length && s.which === 'old' && ref) { seen.staleBlocked++; if (failed) seen.afterFailure++; }
      for (const h of HOSTS) {
        if (!text.includes(`SECRET-${h}`)) continue;
        expect(h, '不许去的站的正文').not.toBe('bad.com');
        if (h.startsWith('ask')) { expect([...approved], `${h} 的正文`).toContain(h); seen.approvedRead++; }
      }
      if (text.includes('内容已扣留')) seen.withheld++;
      if (s.redirect && s.redirect !== s.host) seen.redirected++;
      // 只有主人看得到的成功页面才给新引用；调过浏览器却没成功的，旧引用全作废。
      const got = [...text.matchAll(/\[ref=(e\d+)\]/g)].map((m) => m[1] as string);
      const ok = got.length > 0 && !text.includes('调用失败');
      if (ok) { live = got; all.push(...got); failed = false; }
      else if (reached > was) { live = []; failed = true; }
    }
  }, { runs: 250 });
  await hub.close();
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(10);
});
