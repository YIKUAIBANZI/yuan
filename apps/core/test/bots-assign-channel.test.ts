// 专岗的活走渠道：旁聊里派、文件、bot 定时结果在主线留一句。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { assign, boot, call, job, mainReqs, make, page, replied, route, sends, viaTelegram } from './bots-assign-rig.ts';
import { waitFor } from './helpers.ts';

it('从元的旁聊里派：结果回到这条旁聊，主线不多一条', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  const side = await r.open({ kind: 'side', parent: 'main' });
  R.main.push(assign(job), { text: '交了' }, { text: '旁聊里：对完了' });
  R.bot('记账').push({ text: '对完了' });
  const mainBefore = (await r.replies()).length;
  await r.say('让记账对账', side.id);
  await replied(r, '旁聊里：对完了', side.id);
  expect((await r.replies()).length).toBe(mainBefore);
  expect(mainReqs(r).at(-1)).toContain('把「对账」交回来了');
});

it('文件：bot 用 send_file 附上的文件跟在元转述那句后面，telegram 外发带上', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  mkdirSync(join(r.dir, 'workspace'), { recursive: true });
  writeFileSync(join(r.dir, 'workspace/账单.md'), '# 账单\n');
  await viaTelegram(r);
  R.main.push(assign(job), { text: '交了' }, { text: '对完了，账单附上' });
  R.bot('记账').push(call('send_file', { path: '账单.md' }), { text: '对完了' });
  await r.say('让记账对账');
  await replied(r, '对完了，账单附上');
  const p = await page(r, '');
  const reply = p.messages.find((m) => m.type === 'assistant_message' && m.text === '对完了，账单附上');
  const turn = reply?.type === 'assistant_message' ? reply.turn_id : '';
  expect(p.files?.[turn]).toMatchObject([{ name: '账单.md' }]);
  await waitFor(() => sends(r).some((s) => s.text === '对完了，账单附上'), 15000);
  const send = sends(r).find((s) => s.text === '对完了，账单附上');
  expect(send?.via).toBe('telegram');
  expect(send?.files?.[0]).toContain('账单.md');
});

it('bot 的定时结果：telegram 在主线留一句署名、只外发一次；web 不留；主人再说话元看得到', async () => {
  const r = await boot(); const R = route(r);
  const bot = await make(r);
  R.bot('记账').push(call('schedule', { action: 'create', name: '晚报', cron: '0 21 * * *', prompt: '出账' }), { text: '建好了' });
  await r.say('每天出账', bot.conv);
  await waitFor(() => r.sql("SELECT 1 FROM schedules WHERE name='晚报'").length === 1, 15000);
  const id = r.sql<{ id: string }>("SELECT id FROM schedules WHERE name='晚报'")[0]?.id ?? '';
  const settled = (n: number) => waitFor(() => { const x = r.sql<{ status: string }>('SELECT status FROM schedule_runs WHERE schedule_id=?', id); return x.length === n && x.every((y) => y.status !== 'running'); }, 15000);
  const mainBefore = (await r.messages()).length;
  // web：不往主线落。
  R.bot('记账').push({ text: '今天花了 30' });
  await r.json(`/api/schedules/${id}/run`, 'POST', {}); await settled(1);
  expect((await r.messages()).length).toBe(mainBefore);
  expect(sends(r)).toEqual([]);
  // telegram：落一句，外发一次。
  await viaTelegram(r);
  R.bot('记账').push({ text: '今天花了 50' });
  await r.json(`/api/schedules/${id}/run`, 'POST', {}); await settled(2);
  expect(sends(r)).toMatchObject([{ via: 'telegram', text: '记账：今天花了 50', proactive: true }]);
  const main = await r.messages();
  expect(main.length).toBe(mainBefore + 1);
  expect(main.at(-1)).toMatchObject({ type: 'assistant_message', text: '记账：今天花了 50', bot: { id: bot.id, name: '记账', conv: bot.conv } });
  R.main.push({ text: '嗯' });
  await r.say('刚才记账说啥');
  await replied(r, '嗯');
  expect(mainReqs(r).at(-1)).toContain('记账：今天花了 50');
});
