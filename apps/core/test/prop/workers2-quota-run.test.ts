import { expect, it } from 'vitest';
import { product } from './kit.ts';
import { procRig } from './workers2-proc-rig.ts';

const PHRASE = "You've hit your weekly limit · resets Nov 10 at 3am";
const five = "You've hit your 5-hour limit · resets 5:10am (Asia/Shanghai) · out of usage credits";
const chunks = (text: string, size: number) => text.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g')) as string[];

it('整条是额度原话就停下等额度、之后断线也不重试，只是引述则不算', async () => {
  const messages = [
    { text: PHRASE, quota: true }, { text: five, quota: true },
    { text: `日志里写着「${PHRASE}」，我处理好了。`, quota: false }, { text: `原话如下：\n\`\`\`\n${five}\n\`\`\``, quota: false },
  ];
  const cases = [...product(messages, ['stop', 'error', 'exit', 'hangup'] as const)].filter(([m, end]) => m.quota || end === 'stop' || end === 'exit');
  const seen = { quota: 0, quoted: 0 };
  await Promise.all(cases.map(async ([m, end], i) => {
    const { f, settled } = procRig(() => ({ chunks: chunks(m.text, [1, 7, 500][i % 3] as number), end }));
    await f.execute('start_assignment'); await settled();
    const where = `${m.text} / ${end}`;
    const events = f.ledger.db.prepare("SELECT 1 FROM worker_events WHERE kind='worker_quota'").all();
    expect(events, where).toHaveLength(m.quota ? 1 : 0);
    const retry = f.effects().filter((e) => e.kind === 'resume');
    if (m.quota) {
      expect(f.tickets.get(f.ticket.id)?.status, where).toBe('waiting_user');
      expect(retry, where).toEqual([]); seen.quota++;
    } else {
      expect(retry.length, where).toBe(end === 'stop' ? 0 : 1); seen.quoted++;
    }
  }));
  expect(seen).toEqual({ quota: 8, quoted: 4 });
});
