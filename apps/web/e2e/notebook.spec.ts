import { expect, test } from './fixture.ts';
import { present } from '../../core/test/helpers.ts';

for (const width of [1360,390,320]) test('随记与待办 · 聊天和面板 '+width,async({yuan,page})=>{
  await page.setViewportSize({width,height:860});
  await yuan.open(page);
  const original='记一下，以后挂件也可以离线同步';
  yuan.llm.plan.push({toolCalls:[{name:'jot',arguments:{op:'add',kind:'idea',text:'挂件离线同步',topic:'硬件'}}]},{text:'记到硬件里了。'});
  await yuan.send(page,original);
  const receipt=page.locator('.nb-receipt').last();
  await expect(receipt).toContainText('挂件离线同步');
  await receipt.click();
  const pane=page.locator('#workspace');
  const click=(name:string)=>pane.getByRole('button',{name,exact:true}).click();
  await expect(pane.locator('blockquote')).toHaveText(original);
  await click('转为待办');
  await pane.getByLabel('待办内容').fill('验证蓝牙断连恢复');
  await pane.getByRole('button',{name:/^截止日期/}).click();
  await pane.getByRole('group',{name:'常用日期'}).getByRole('button',{name:/^(?:下周一|一周后)$/}).last().click(); // 周一那天两个是同一天，只留「下周一」
  await pane.getByRole('button',{name:/^提醒/}).click();
  await click('明天 09:00');
  await click('保存');
  await click('先别催');
  await click('不设日期，由我主动恢复');
  await expect(pane).toContainText('等我主动提起');
  await expect(pane).toContainText(/提醒 .*09:00 · 待触发/);
  await page.evaluate(async()=>{ await Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{}))); });
  await page.screenshot({path:test.info().outputPath('detail-'+width+'.png')});
  await click('回到对话');
  await expect(page.locator('.msg-banz').filter({hasText:original})).toBeInViewport();
  await page.locator('.chat-head button[aria-label="任务"]').click();
  if(await pane.getByRole('button',{name:'返回',exact:true}).count()) await click('返回');
  await pane.locator('[data-row-note=home]').click();
  await click('新建随记');
  await pane.locator('textarea').fill('给外壳留一个可拆装的卡扣');
  await click('保存随记');
  await expect(pane).toContainText('可拆装');
  await expect(pane).toContainText('验证蓝牙断连恢复');
  await expect.poll(()=>pane.locator('.nb').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await page.evaluate(async()=>{ await Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{}))); });
  await page.screenshot({path:test.info().outputPath('home-'+width+'.png')});
  await click('完成 验证蓝牙断连恢复');
  await click('撤销');
  await click('搜索全部');
  await pane.getByRole('searchbox').fill('以后挂件');
  await pane.getByText('验证蓝牙断连恢复',{exact:false}).first().click();
  // 误点完成再撤销：先别催和没响的提醒都还在。
  await expect(pane).toContainText('等我主动提起');
  await expect(pane).toContainText('待触发');
  await click('改为随记');
  await click('归档');
  await expect(pane).toContainText('已归档');
  await click('返回');
  await click('返回');
  await click('查看提醒');
  await click('新建提醒');
  await pane.locator('textarea').fill('拿样品');
  await click('明天 09:00');
  await click('创建提醒');
  await expect(pane.locator('[data-group=mine]')).toContainText('拿样品');
  await pane.getByText('拿样品',{exact:false}).first().click();
  await click('改期');
  await click('明天 09:00');
  await click('推后 30 分钟');
  await click('保存');
  await expect(pane.locator('[data-group=mine]')).toContainText('9:30');
  await click('取消提醒');
  await expect(pane).not.toContainText('拿样品');
});

test('今天页直接列待办：先到期的在前、最多三件，勾掉能撤销，标题进随记与待办',async({yuan,page})=>{
  await yuan.open(page);
  await page.evaluate(async()=>{
    for(const [text,due_on] of [['买耳机'],['续身份证','2030-05-06'],['寄证明','2020-01-01'],['交材料','2030-01-01']])
      await fetch('/api/notebook',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({op:'add',kind:'todo',text,...(due_on&&{due_on})})});
  });
  await page.reload();
  const group=page.locator('#workspace').getByRole('region',{name:'随记与待办',exact:true});
  // 右栏宽屏默认开着，刚重载时还没画出来：看钮按没按下，不看面板在不在，不然一点反而关掉。
  const toggle=page.locator('.chat-head button[aria-label="任务"]');
  if(await toggle.getAttribute('aria-pressed')!=='true') await toggle.click();
  const rows=group.locator('.task-row');
  await expect(rows).toHaveText([/寄证明.*逾期/,/交材料/,/续身份证/]);
  await group.getByRole('button',{name:'办完 寄证明',exact:true}).click();
  await expect(rows).toHaveText([/交材料/,/续身份证/,/买耳机/]);
  await group.getByRole('button',{name:'撤销',exact:true}).click();
  await expect(rows.first()).toContainText('寄证明');
  await rows.first().click();
  await expect(page.locator('#workspace blockquote')).toHaveText('寄证明');
  await page.locator('#workspace').getByRole('button',{name:'返回',exact:true}).click();
  await group.locator('[data-row-note=home]').click();
  await expect(page.locator('#workspace')).toContainText('我的待办');
});

test('新建提醒只打一句话：点「明天 09:00」回车就建好；月历点一天能改日期', async ({ yuan, page }) => {
  await yuan.open(page);
  const toggle = page.locator('.chat-head button[aria-label="任务"]');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  const pane = page.locator('#workspace');
  const click = (name: string) => pane.getByRole('button', { name, exact: true }).click();
  await pane.locator('.ws-tabs').getByRole('button', { name: '定时', exact: true }).click();
  await pane.getByRole('button', { name: '新建提醒' }).first().click();
  await pane.locator('textarea').fill('带上门禁卡');
  await click('明天 09:00');
  await pane.locator('textarea').press('Enter');
  const mine = pane.locator('[data-group=mine]');
  await expect(mine).toContainText('带上门禁卡');
  await expect(mine).toContainText('9:00');

  await mine.getByText('带上门禁卡', { exact: false }).first().click();
  await click('改期');
  await pane.getByRole('button', { name: /^日期/ }).click();
  await click('下个月');
  const day = pane.locator('.cal-day:not([data-out])[data-day$="-15"]');
  const picked = present(await day.getAttribute('data-day'));
  await day.click();
  await expect(day).toHaveAttribute('aria-pressed', 'true');
  await click('保存');
  await expect(mine).toContainText(`${Number(picked.slice(5, 7))}月15日`);
});
