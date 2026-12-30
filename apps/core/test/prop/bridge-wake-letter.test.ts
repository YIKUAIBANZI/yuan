import { expect, it } from 'vitest';
import { notification } from '../../src/agent-bridge/transport.ts';
import type { Delivery } from '../../src/agent-bridge/delivery.ts';
import { everyOne, product } from './kit.ts';

it('哪一种唤醒信都写明可以上传回件附件，禁令只在那句许可之外', () => {
  const n = everyOne(product(['muse', 'dots'], ['probe', 'task', 'message'], [null, '交一张图'], ['做张海报', '']), ([provider, kind, criteria, text]) => {
    const { body } = notification({ provider, kind, criteria, text, address: 'a@b.invalid', message_id: 'm-12345678', token: 'tok', phase: 'sending', expires: 0, woken_at: null } as Delivery);
    const sentences = body.split(/[。\n]/);
    const allow = sentences.findIndex((s) => /要交文件.*upload.*(授权|可以)/.test(s));
    expect(allow).toBeGreaterThanOrEqual(0);
    for (const [i, s] of sentences.entries()) {
      if (!/仅回复|不要|不得|不执行|不对外|禁止|不上传|不发送/.test(s)) continue;
      // 邮件本身别转发、别回正文，这句与上传无关。
      if (s.startsWith('不要在邮件中回复正文')) continue;
      expect(i).toBeGreaterThan(allow);
      expect(s).toMatch(/^除此之外/);
      expect(s).not.toMatch(/上传|附件|交文件/);
    }
  });
  expect(n).toBe(24);
});
