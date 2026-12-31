import { expect, it } from 'vitest';
import { product } from './kit.ts';
import { computerRig } from './mcp-computer-rig.ts';
import { platform } from '../../src/platform/index.ts';

it.skipIf(!platform.info.can.computer)('电脑操控：系统没确认办成的每一种回应，都不当作成功', async () => {
  const c = await computerRig();
  let failed = 0, passed = 0;
  for (const [confirm, submit] of product([undefined, 'accepted', 'partial', 'unknown', 'rejected', '乱写'] as const, [true, false])) {
    c.setTree({ ...(confirm !== undefined && { confirm }) });
    const ref = (await c.refs()).find((r) => r.endsWith('.2')) as string;
    const r = await c.call('type_into', { ref, text: '好', submit, effect: 'none' });
    // 假助手照 main.swift：回车那一步没被系统收下就是 partial。
    const ok = !submit || confirm === undefined || confirm === 'accepted';
    expect(r.isError, `${confirm} ${submit} ${r.text}`).toBe(!ok);
    if (ok) passed++; else { failed++; expect(JSON.parse(r.text)).toMatchObject({ status: 'partial', retry: false }); }
  }
  expect([failed, passed]).toEqual([4, 8]);
  await c.hub.close();
});
