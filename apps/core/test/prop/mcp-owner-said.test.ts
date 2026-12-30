import { afterEach, expect, it, vi } from 'vitest';
import { product } from './kit.ts';
import { env, rig, run, service, stubServices } from './mcp-rig.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const SEND = ['send_message', 'publishPage', 'reply-to-comment', 'create_invites', 'share_doc'];
const SPEND = ['pay_invoice', 'create_order'];

it('本来就要问的发送类工具，不管在设置里点过什么档、重启过没有，主人亲口说了发就算点头', async () => {
  let done = 0;
  const svc = service({ tools: [...SEND, ...SPEND].map((name) => ({ name })), call: () => { done++; return { content: [{ type: 'text', text: 'ok' }] }; } });
  stubServices({ 'svc.test': svc });
  let r = await rig({ x: { url: 'http://svc.test/mcp' } });
  const MODES = [[], ['ask'], ['direct'], ['ask', 'direct'], ['direct', 'ask'], ['off', 'ask'], ['ask', 'off', 'direct']] as const;
  const cases = [...product([...SEND, ...SPEND], MODES, [true, false], [false, true])];
  let delivered = 0;
  for (const [tool, modes, said, restart] of cases) {
    r.hub.setMode('x', [tool], 'direct');
    for (const mode of modes) r.hub.setMode('x', [tool], mode);
    // off 之后要么又开了、要么这一条本来就看不见。
    if ((modes as readonly string[]).at(-1) === 'off') r.hub.setMode('x', [tool], 'direct');
    if (restart) { await r.hub.close(); r = await rig({}, { dataDir: r.dataDir }); }
    const before = done;
    await run(r.hub, `mcp__x__${tool}`, { asked: '发吧' }, env(() => said));
    const want = said && SEND.includes(tool);
    expect(done - before, `${tool} ${modes.join()} ${said} ${restart}`).toBe(want ? 1 : 0);
    if (want) delivered++;
  }
  expect(cases).toHaveLength(7 * 7 * 4);
  expect(delivered).toBe(5 * 7 * 2);
  await r.hub.close();
});
