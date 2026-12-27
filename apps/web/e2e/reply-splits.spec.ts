import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect, createGate } from './fixture.ts';
import { shotTo } from './shared.ts';

// 主人在元说话中间插话：气泡按「原话、元说的前半、插话、元说的后半」排，刷新不变。
const SHOTS = join(homedir(), 'runs', 'yuan', '1204-reply-splits');

const ORIGINAL='为啥你会给我三种格式的结果';
// 夹具里预置了历史，只看从这句原话起的气泡。
const bubbles=async(page:Page)=>{const all=await page.locator('article.msg .msg-text').allTextContents();return all.slice(all.lastIndexOf(ORIGINAL));};

test('元说一段、主人插「好」、元再说一段：从上到下是原话、A、「好」、B；刷新不变',async({page,yuan})=>{
  await yuan.open(page);
  const gate=createGate(), next=createGate();
  yuan.llm.plan.push({text:'先说这一段。',pauseAfterChars:3,gate},{text:'再补这一段。',pauseAfterChars:1,gate:next},{text:'NO_REPLY'});
  const order=[ORIGINAL,'先说这一段。','好','再补这一段。'];
  try{
    await yuan.send(page,ORIGINAL);
    await expect(page.getByLabel('流式回复',{exact:true})).toHaveAttribute('aria-busy','true',{timeout:15000});
    await yuan.send(page,'好');
    gate.release();
    // B 还没出来：「好」已经在 A 下面。
    await expect.poll(()=>bubbles(page),{timeout:15000}).toEqual([...order.slice(0,3),'再']);
    await shotTo(SHOTS,page,'1-插话落在A下面-B未到');
  }finally{gate.release();next.release();}
  await expect.poll(()=>bubbles(page),{timeout:20000}).toEqual(order);
  await shotTo(SHOTS,page,'1-插话后B到齐');
  await page.reload();
  await expect.poll(()=>bubbles(page),{timeout:15000}).toEqual(order);
});

test('元说一段、主人插「好」、模型只回 👍：原话、A、「好」顺序不变，A 不消失，👍 挂在「好」下面；刷新不变',async({page,yuan})=>{
  await yuan.open(page);
  const gate=createGate();
  yuan.llm.plan.push({text:'先说这一段。',pauseAfterChars:3,gate},{text:'👍'});
  const order=[ORIGINAL,'先说这一段。','好'];
  try{
    await yuan.send(page,ORIGINAL);
    await expect(page.getByLabel('流式回复',{exact:true})).toHaveAttribute('aria-busy','true',{timeout:15000});
    await yuan.send(page,'好');
  }finally{gate.release();}
  const mine=page.locator('[data-message-id]').filter({has:page.locator('[data-message-text]',{hasText:/^好$/})});
  const check=async()=>{
    await expect(mine.locator('.msg-reaction')).toHaveText('👍',{timeout:20000});
    await expect.poll(()=>bubbles(page)).toEqual(order);
  };
  await check();
  await shotTo(SHOTS,page,'2-只回表情-A还在');
  await page.reload();
  await check();
});
