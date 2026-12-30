import { bridgePath, reviewNext } from '../../core/src/agent-bridge/desk.ts';
import { present } from '../../core/test/helpers.ts';
import { openMailbox } from '../../core/src/agent-bridge/mailbox.ts';
import { test, expect } from './fixture.ts';

test('直接留言按联系人隔离，元拟任务经本人确认才可领取', async ({ page, yuan }) => {
  await yuan.open(page);
  yuan.llm.plan.push({ toolCalls: [{ name: 'delegate_external_ai', arguments: {
    provider: 'dots', text: '比较两个方案', criteria: '列出差异', reason: '需要对照分析',
  } }] }, { text: '请核对外部任务' });
  await yuan.send(page, '让外部 AI 比较两个方案');
  const side = page.locator('nav.side');
  const entry = side.getByRole('button', { name: /ChatGPT dots/ });
  await entry.click();
  const chat = page.locator('.bridge');
  await expect(chat.getByText('比较两个方案', { exact: true })).toBeVisible();
  const db = openMailbox(bridgePath(yuan.data));
  try {
    const dots = db.bind('dots');
    expect(dots.list({ channel: 'default' }).messages).toHaveLength(0);
    await chat.getByRole('button', { name: '确认派发' }).click();
    await expect(chat.getByText('已存入本机，等待领取')).toBeVisible();
    expect(dots.list({ channel: 'default' }).messages).toHaveLength(1);
    await side.getByText('Meta Muse').click();
    await chat.getByText('先用本机信箱').click();
    await chat.getByLabel('消息正文').fill('这里是给 Muse 的留言');
    await chat.getByRole('button', { name: '存入本机' }).click();
    await expect(chat.getByText('这里是给 Muse 的留言')).toBeVisible();
    const muse = db.bind('muse');
    // 正文先在输入框里就看得到，存进信箱要晚一点。
    await expect.poll(() => db.history('muse')).toHaveLength(1);
    const { message_id } = present(db.history('muse')[0]);
    const { lease_id } = muse.claim({ message_id, idempotency_key: 'a' });
    muse.update({ message_id, lease_id, idempotency_key: 'b', text: '这是本地模拟回复', status: 'done' });
    await expect(chat.getByText('这是本地模拟回复')).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('bridge.png') });
    await chat.getByRole('button', { name: '任务', exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(chat).toBeInViewport();
    await expect(chat).toHaveCSS("width", "390px");
    await expect.poll(() => chat.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await chat.getByRole('button', { name: '展开侧边栏' }).click();
    await side.getByText('Claude Duet').click();
    await expect(chat.getByText('这里是给 Muse 的留言')).toHaveCount(0);
    await chat.getByRole('button', { name: '展开侧边栏' }).click();
    await entry.click();
    await expect(chat.getByText('比较两个方案', { exact: true })).toBeVisible();
    const job = db.history('dots')[0];
    if (!job) throw new Error('未收到任务');
    const lease = dots.claim({ message_id: job.message_id, idempotency_key: 'take' });
    const report = { message_id: job.message_id, lease_id: lease.lease_id };
    dots.update({ ...report, idempotency_key: 'progress', text: '正在对照两份材料' });
    dots.update({ ...report, idempotency_key: 'reply', text: '仅找到第一份材料', status: 'done' });
    await reviewNext(yuan.data, async () => JSON.stringify({ verdict: 'revision', summary: '缺少第二份材料，无法核对差异。' }));
    await expect(chat.getByText('缺少第二份材料，无法核对差异。')).toBeVisible();
    await expect(chat.getByText('正在对照两份材料')).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('task.png') });
    await page.keyboard.press('Escape');
    await expect(chat).toHaveCount(0);
  } finally { db.close(); }
});

test('回信按 Markdown 排好；没回的说走到哪，回了就不再写状态；验收意见跟在回信下面', async ({ page, yuan }) => {
  const db = openMailbox(bridgePath(yuan.data));
  const answer = (text: string, failed = false) => {
    const row = db.delivery.active('muse');
    if (!row) throw new Error('没有待投递的');
    db.delivery.phase(row.message_id, 'queued', 'sending');
    db.delivery.finish('muse', row.token, text, failed);
  };
  try {
    db.delivery.start({ provider: 'muse', address: 'someone@muse.ai', automatic: true });
    answer(db.delivery.active('muse')?.text ?? '');
    db.bind('muse').propose('main', { text: '查今天的新闻\n\n1. 写清时刻\n2. 附链接', criteria: '每条都有链接', reason: '它能联网', key: 'k' });
    await yuan.open(page);
    await page.locator('[data-conv="bridge:muse"]').click();
    const chat = page.locator('.bridge');
    await expect(chat.locator('.who-tag')).toHaveText('Muse自主派出任务');
    // 「邮件和 MCP 已验证」是元填的，不当成对方说的话。
    await expect(chat.locator('.msg-yuan')).toHaveCount(0);
    const card = chat.locator('.bridge-task');
    await expect(card.locator('.handoff-state')).toHaveText('排队中');
    await expect(card.locator('ol > li')).toHaveCount(2);
    await expect(card.getByText('每条都有链接')).toBeHidden();
    await card.getByText('验收条件').click();
    await expect(card.getByText('每条都有链接')).toBeVisible();
    answer('**只有 1 条**\n\n## OPPO 推送更新\n- 来源：[News18](https://example.com/a)\n\n| 条目 | 状态 |\n| --- | --- |\n| ColorOS | 推送中 |\n\n![图](https://example.com/p.png)<img src=x>');
    db.review(db.history('muse')[0]?.message_id ?? '', 'uncertain', '没写发布时刻');
    const reply = chat.locator('.msg-yuan');
    await expect(reply.locator('strong')).toHaveText('只有 1 条');
    await expect(reply.getByRole('heading', { name: 'OPPO 推送更新' })).toBeVisible();
    await expect(reply.getByRole('link', { name: 'News18' })).toHaveAttribute('href', 'https://example.com/a');
    await expect(reply.locator('td')).toHaveText(['ColorOS', '推送中']);
    // 对方写的图和 HTML 不加载。
    await expect(reply.locator('img')).toHaveCount(0);
    await expect(card.locator('.handoff-state')).toHaveCount(0);
    await expect(chat.locator('.bridge-verdict')).toContainText('待核实');
    await expect(chat.locator('.bridge-verdict')).toContainText('没写发布时刻');
    // 左栏那行也不露 Markdown 记号。它自己 12 秒才问一次，这里催一下。
    await page.evaluate(() => { window.dispatchEvent(new Event('yuan:bridge')); });
    await expect(page.locator('[data-conv="bridge:muse"] .side-row-sub')).toContainText('只有 1 条');
    await expect(page.locator('[data-conv="bridge:muse"] .side-row-sub')).not.toContainText('*');
    await chat.getByLabel('消息正文').fill('再查一下');
    await chat.getByRole('button', { name: '发送' }).click();
    await expect(chat.locator('.msg-banz .bridge-state')).toHaveText('排队中');
    await expect(chat.getByLabel('消息正文')).toHaveValue('');
    answer('来源页打不开', true);
    await expect(chat.locator('.msg-yuan .bridge-state')).toHaveText('未完成');
    await expect(chat.locator('.msg-banz .bridge-state')).toHaveCount(0);
    await chat.locator('button.who-main').click();
    await expect(chat.getByText('邮件和 MCP 已验证')).toBeVisible();
    await chat.locator('button.who-main').click();
    await expect(chat.getByText('来源页打不开')).toBeVisible();
  } finally { db.close(); }
});

test('和外部 AI 的对话往上翻一小格，轮询回来不拽回底', async ({ page, yuan }) => {
  const db = openMailbox(bridgePath(yuan.data));
  const answer = (text: string) => {
    const row = db.delivery.active('muse');
    if (!row) throw new Error('没有待投递的');
    db.delivery.phase(row.message_id, 'queued', 'sending');
    db.delivery.finish('muse', row.token, text, false);
  };
  try {
    db.delivery.start({ provider: 'muse', address: 'someone@muse.ai', automatic: true });
    answer(db.delivery.active('muse')?.text ?? '');
    db.bind('muse').propose('main', { text: '查今天的新闻', criteria: '每条都有链接', reason: '它能联网', key: 'k' });
    answer(Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 段，凑够一屏高度用的话。`).join('\n\n'));
    await page.setViewportSize({ width: 1280, height: 600 });
    await yuan.open(page);
    await page.locator('[data-conv="bridge:muse"]').click();
    const chat = page.locator('.bridge-log');
    const fromBottom = () => chat.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
    await expect(chat.getByText('第 30 段，凑够一屏高度用的话。')).toBeVisible();
    await expect.poll(fromBottom).toBeLessThan(2);
    await chat.hover();
    await page.mouse.wheel(0, -30);
    await expect.poll(fromBottom).toBeGreaterThan(10);
    const top = await chat.evaluate(el => el.scrollTop);
    // 等两次：翻的那一刻可能已有一次在路上；第二次发出时，前一次的结果早排到页面上了。
    for (let i = 0; i < 2; i++) await page.waitForResponse(r => r.url().endsWith('/api/bridge?provider=muse'));
    expect(Math.abs(await chat.evaluate(el => el.scrollTop) - top)).toBeLessThanOrEqual(1);
  } finally { db.close(); }
});

test('左栏直达、搜索、连接说明和联系人草稿独立', async ({ page, yuan }) => {
  await yuan.open(page);
  const side = page.locator('nav.side');
  const original = page.getByRole('combobox', { name: '写给元的消息', exact: true });
  await original.fill('留给元的草稿');
  await side.getByText('ChatGPT dots').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(side.locator('[aria-current=page]')).toHaveCount(1);
  await expect(original).toBeHidden();
  const input = page.getByLabel('消息正文');
  await page.getByText('先用本机信箱').click();
  await input.fill('只给 dots');
  await side.getByText('Meta Muse').click();
  await page.getByText('先用本机信箱').click();
  await expect(input).toHaveValue('');
  await side.getByRole('combobox').fill('duet');
  await side.getByRole('combobox').press('Enter');
  await expect(page.locator('.bridge header')).toContainText('Claude Duet');
  await page.getByText('首次设置助手').click();
  await expect(page.getByText(/登录 Claude/)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('guide.png') });
  await side.getByText('ChatGPT dots').click();
  await expect(input).toHaveValue('只给 dots');
  await side.locator('.side-yuan').click();
  await expect(original).toBeVisible();
  await expect(original).toHaveValue('留给元的草稿');
});

test('灰色头像等待回信，配对后同步头像昵称，断开后保留资料并变灰', async ({ page, yuan }) => {
  await yuan.open(page);
  const row = page.locator('[data-conv="bridge:dots"]');
  const mark = row.locator('.bridge-mark');
  await row.click();
  await expect(mark).toHaveCSS('filter', 'grayscale(1)');
  await expect(page.getByText('连接已有助手')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('start.png') });
  await page.getByText('连接已有助手').click();
  await page.getByText('下一步', { exact: true }).click();
  await page.getByText('已有本机 MCP 客户端').click();
  await page.getByText('开始本机配对').click();
  await expect(page.getByText('等待客户端回信')).toBeVisible();
  await expect(mark).toHaveAttribute('data-lit', 'false');
  const db = openMailbox(bridgePath(yuan.data));
  try {
    const challenge = db.pairing.challenge('dots');
    if (!challenge) throw new Error();
    const avatar = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = c.height = 100;
      const ctx = c.getContext('2d');
      if (!ctx) throw new Error();
      ctx.fillStyle = '#dcefe1'; ctx.fillRect(0,0,100,100);
      ctx.font = '60px sans-serif'; ctx.fillText('🌱',12,70);
      return c.toDataURL();
    });
    db.pairing.confirm('dots', { challenge, greeting: '你好，这是本机配对回信。', name: '小七', avatar });
    await expect(row.getByText('小七')).toBeVisible();
    await expect(mark.locator('img')).toHaveAttribute('src', avatar);
    await expect(mark).toHaveCSS('filter', 'none');
    await expect(page.locator('.bridge-log').getByText('你好，这是本机配对回信。')).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('lit.png') });
    await page.locator('.bridge button.who-main').click();
    await page.getByLabel('显示名称').fill('豆芽');
    await page.getByText('保存资料').click();
    await expect(row.getByText('豆芽')).toBeVisible();
    await page.locator('.bridge button.who-main').click();
    await page.getByText('断开连接').click();
    await page.getByText('确认断开').click();
    await expect(mark).toHaveCSS('filter', 'grayscale(1)');
    await expect(row.getByText('豆芽')).toBeVisible();
    await expect(row).toContainText('重新连接');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.bridge button.who-main').click();
    await expect(page.getByText('连接已有助手')).toBeInViewport();
    await expect(page.locator('.bridge')).toHaveCSS('width','390px');
    await page.screenshot({ path: test.info().outputPath('reconnect.png') });
  } finally { db.close(); }
});

test('邮件接入需明确授权，未连接 Gmail 时不假装成功', async ({page,yuan})=>{
  await yuan.open(page);
  await page.locator('[data-conv="bridge:muse"]').click();
  await page.getByText('用助手邮箱连接').click();
  await expect(page.getByRole('checkbox',{name:/自主派出任务/})).not.toBeChecked();
  await page.getByLabel('助手专属邮箱').fill('private@example.org');
  await page.getByRole('button',{name:'发送验证邮件'}).click();
  await expect(page.getByRole('alert')).toContainText('专属邮箱');
  await page.getByLabel('助手专属邮箱').fill('example@muse.ai');
  await page.getByRole('button',{name:'发送验证邮件'}).click();
  await expect(page.getByRole('alert')).toContainText('Gmail');
  await expect(page.locator('[data-conv="bridge:muse"] .bridge-mark')).toHaveAttribute('data-lit','false');
});
