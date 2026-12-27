import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('./intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { FakeSource, mountBoard, source, stubBoard } from './board-harness.ts';
import { Composer } from '../src/composer.tsx';
import { ChatLog } from '../src/chat-log.tsx';
import { quoteBody } from '../src/quote-body.ts';
type E=ReactElement<{children?:unknown;'aria-label'?:string;onClick?:()=>void;onChange?:(e:unknown)=>void;onSubmit?:(e:unknown)=>void}>;
function nodes(x:unknown):E[]{if(Array.isArray(x))return x.flatMap(nodes);if(!x||typeof x!=='object'||!('props'in x))return [];const e=x as E;return [e,...nodes(e.props.children)];}
const fetcher=vi.fn<typeof fetch>();
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status});
let messages:unknown[];let threads:unknown[];
beforeEach(()=>{messages=[{event_id:'m',actor:'banz',text:'原消息',thread_id:'thr-original',device_seq:1}];threads=[{id:'thr-original',title:'原线索标题',first_event_id:'m'}];fetcher.mockReset();
  // 发送后会重读快照，GET 要回一份像样的。
  fetcher.mockImplementation(async(url,init)=>init?.method==='POST'?json({event_id:'sent'},202):String(url)==='/api/threads'?json({threads}):String(url).startsWith('/api/messages')?json({messages,notes:{},pending:[],status:'idle'}):json({},404));vi.stubGlobal('fetch',fetcher);});
afterEach(()=>{vi.unstubAllGlobals();FakeSource.instances=[];});
/** 挂看板、连上事件流，等消息和线索读回来。对话和输入框展开到原生元素。 */
async function open(){
  stubBoard();
  const board=mountBoard({expand:[ChatLog,Composer]});
  source().onopen?.();
  await vi.waitFor(()=>{expect(nodes(board.all()).some(e=>e.props['aria-label']==='消息所属线索'||e.props['aria-label']==='回复')).toBe(true);});
  return board;
}
const find=(board:Awaited<ReturnType<typeof open>>,test:(e:E)=>boolean)=>(board.all() as unknown as E[]).find(test);
it('回复一句：发出去带引的原话、回的那句和它的thread_id',async()=>{
  const board=await open();
  find(board,e=>e.type==='button'&&e.props['aria-label']==='回复')?.props.onClick?.();
  find(board,e=>e.type==='textarea')?.props.onChange?.({target:{value:'接着说'}});
  find(board,e=>e.type==='form')?.props.onSubmit?.({preventDefault:vi.fn()});
  // core 回话之前，那句已经带着线索挂在对话末尾。
  await vi.waitFor(()=>expect(fetcher).toHaveBeenCalledWith('/api/messages',expect.objectContaining({method:'POST'})));
  const sent=JSON.parse(fetcher.mock.calls.find(c=>c[1]?.method==='POST')?.[1]?.body as string);
  expect(sent).toMatchObject({text:quoteBody([{text:'原消息',note:''}],'接着说'),thread_id:'thr-original',reply_to:'m'});
  // 对话里那句待落定的话也记在这条线索上。
  expect(board.chatLog().state.outbox).toEqual([expect.objectContaining({thread_id:'thr-original'})]);
});
it('非主线消息展示线索标题，主线不展示标签',async()=>{
  messages.push({event_id:'main',actor:'banz',text:'主线消息',thread_id:'thr-main',device_seq:2});
  const board=await open();
  await vi.waitFor(()=>expect((board.all() as unknown as E[]).filter(e=>e.props['aria-label']==='消息所属线索')).toHaveLength(1));
  expect(find(board,e=>e.props['aria-label']==='消息所属线索')?.props.children).toBe('原线索标题');
});
