import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { bridgePath } from '../src/agent-bridge/desk.ts';
import { openMailbox } from '../src/agent-bridge/mailbox.ts';
import { reviewPair } from '../src/agent-bridge/batch.ts';
import { links, resolvePublic } from '../src/agent-bridge/evidence.ts';

const fixture = () => {
  const dir = mkdtempSync(join(tmpdir(),'yuan-pair-'));
  const box = openMailbox(bridgePath(dir));
  const q = box.delivery;
  function answer(p: 'dots'|'muse', failed = false) {
    const item = q.active(p);
    if (!item) throw Error('missing');
    q.phase(item.message_id,'queued','sent');
    q.finish(p,item.token,item.kind === 'probe' ? item.text : '报道 https://example.org/' + p,failed);
  }
  for (const p of ['dots','muse'] as const) {
    q.start({provider:p,address:p === 'dots' ? 'bot@dotmail.com' : 'bot@muse.ai',automatic:true});
    answer(p);
  }
  const send = (p: 'dots'|'muse', scope='a', turn='one') =>
    box.bind(p).propose(scope,{key:p+scope+turn,text:'新闻',criteria:'日期',reason:'测试',publicQuery:'AI news'},turn);
  const ok = {verdict:'accepted',summary:'已核对'};
  const deps = {timezone:'Asia/Shanghai', ready:()=>true, publish:vi.fn(),search:vi.fn(async()=>['https://example.org/extra']),
    read:vi.fn(async()=> '原文'), model:vi.fn(async()=>JSON.stringify({muse:ok,dots:ok,brief:'汇总 https://example.org/extra'}))};
  return { dir,box,send,answer,deps };
};

test('同轮齐件再查证，发布失败后重开只重投，不重复验收',async()=>{
  const {dir,box,send,answer,deps}=fixture();
  send('muse');send('dots');answer('muse');
  expect(box.nextReview()).toBeUndefined();
  await reviewPair(dir,deps);
  answer('dots');
  await reviewPair(dir,{...deps,ready:()=>false});
  expect(deps.search).not.toHaveBeenCalled();
  await expect(reviewPair(dir,{...deps,publish:()=>{throw Error('offline');}})).rejects.toThrow('offline');
  box.close();
  await reviewPair(dir,deps);
  await reviewPair(dir,deps);
  expect(deps.read).toHaveBeenCalledTimes(3);
  expect(deps.model).toHaveBeenCalledTimes(1);
  expect(deps.publish).toHaveBeenCalledExactlyOnceWith('a','one',expect.stringContaining('汇总'),[]);
});
test('隔离对话和轮次，缺失证据不得通过',async()=>{
  const {dir,box,send,answer,deps}=fixture();
  send('muse');answer('muse');send('dots','b');answer('dots');send('dots','a','two');answer('dots');
  await reviewPair(dir,deps);
  expect(deps.model).not.toHaveBeenCalled();
  send('dots');answer('dots',true);
  await reviewPair(dir,{...deps,read:async()=>{throw Error('blocked');},model:async()=> JSON.stringify({
    muse:{verdict:'accepted',summary:'ok'},dots:{verdict:'accepted',summary:'ok'},brief:'ok'})});
  expect(deps.publish).toHaveBeenCalledExactlyOnceWith('a','one',expect.stringContaining('无法独立确认'),[]);
  expect(box.history('muse','a').at(-1)).toMatchObject({verdict:'uncertain'});
  box.close();
  expect(links('https://127.0.0.1/ https://u:p@example.org/ https://localhost/ https://a.org:8080/')).toEqual([]);
});

test('派活的那一轮被停了：不汇总，两封回信各自单独验收',async()=>{
  const {dir,box,send,answer,deps}=fixture();
  send('muse');send('dots');answer('muse');answer('dots');
  await reviewPair(dir,{...deps,ready:()=>'stopped'});
  expect(deps.publish).not.toHaveBeenCalled();
  const judged = () => {
    const id = box.nextReview()?.message_id;
    if (id) box.review(id,'accepted','好');
    return id !== undefined;
  };
  expect([judged(),judged(),judged()]).toEqual([true,true,false]);
  await reviewPair(dir,deps);
  expect(deps.publish).not.toHaveBeenCalled();
  box.close();
});

test('代理保留地址须重新解析并再次检查公网地址',async()=>{
  const dns = vi.fn(async()=>Response.json({Answer:[{type:1,data:'127.0.0.1'}]}));
  vi.stubGlobal('fetch',dns);
  try {
    await expect(resolvePublic('example.org','10.0.0.2')).rejects.toThrow('blocked');
    expect(dns).not.toHaveBeenCalled();
    await expect(resolvePublic('example.org','198.18.0.2')).rejects.toThrow('blocked');
    dns.mockResolvedValueOnce(Response.json({Answer:[{type:1,data:'1.1.1.1'}]}));
    await expect(resolvePublic('example.org','198.18.0.3')).resolves.toBe('1.1.1.1');
  } finally { vi.unstubAllGlobals(); }
});
