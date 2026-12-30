import { afterEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readPanelFolds,writePanelFold,foldStorageKey } from '../src/task-panel-state.ts';
import { TasksPane } from '../src/tasks-pane.tsx';
import { groupTasks } from '../src/ui-state.ts';
import type { TaskView } from '@yuan/shared';
const { fakeOps } = await import('./fake-ops.ts');
import { waitingFor } from './pane-waiting.ts';
afterEach(() => vi.unstubAllGlobals());
it('折叠当场保存、重新读取保留且 core namespace 隔离；损坏/不可写存储退化',() => {
  const data = new Map<string,string>();vi.stubGlobal('localStorage',{ getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>data.set(k,v) });
  writePanelFold('a','groups.today',false);writePanelFold('a','plans.p',true);writePanelFold('a','settled.all.yesterday',true);
  expect(readPanelFolds('a')).toEqual({ 'groups.today':false,'plans.p':true,'settled.all.yesterday':true });expect(readPanelFolds('b')).toEqual({});
  data.set(foldStorageKey('a'),'{');expect(readPanelFolds('a')).toEqual({});data.set(foldStorageKey('a'),'[]');expect(readPanelFolds('a')).toEqual({});
  vi.stubGlobal('localStorage',{ getItem:()=>{throw Error('不可读');},setItem:()=>{throw Error('不可写');} });
  expect(writePanelFold('a','groups.running',false)).toEqual({ 'groups.running':false });
});
const task = (id:string,age:number,settled=true):TaskView => ({ id,rev:1,report_mode:'phase',assignment_ids:['a'],title:id,worker:'fake',branch:null,baseline:null,status:'completed',ticket_status:'ended',outcome:'done',accepted_at:settled?new Date().toISOString():null,ended_at:new Date(Date.now()-age*86400000).toISOString(),branch_discarded_at:null,steers:[],delegations:[],events:[],wording:{recorded:'',delivered:null,confirmed:null} });
it('全部每个日桶各有默认收起的已完成；做完待标记完成的留在外面',() => {
  const tasks=[task('今天完成',0),task('昨天完成',1),task('更早完成',3),task('待确认',0,false)];
  const props:Parameters<typeof TasksPane>[0]={tab:'all',grouped:groupTasks(tasks,[]),waiting:waitingFor(groupTasks(tasks,[])),plans:[],eventsOf:()=>[],fresh:()=>false,incomplete:false,taskConvs:[],suggestions:[],onTake:vi.fn(),onDrop:vi.fn(),onTask:vi.fn(),onPlan:vi.fn(),onItem:vi.fn(),onChannel:vi.fn(),onSkills:vi.fn(),onConv:vi.fn(),onConvDone:vi.fn(),onAnswer:vi.fn(),onWait:vi.fn(),onDone:vi.fn(),ops:fakeOps(),onStopPlan:vi.fn()};
  const data=new Map<string,string>();vi.stubGlobal('localStorage',{ getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>data.set(k,v) });
  writePanelFold('unpaired','groups.ended',true);
  const html=renderToStaticMarkup(createElement(TasksPane,props));expect(html.match(/data-fold="settled" aria-expanded="false"/g)).toHaveLength(3);
  expect(html).not.toContain('data-row-task="今天完成"');expect(html).not.toContain('data-row-task="昨天完成"');expect(html).not.toContain('data-row-task="更早完成"');expect(html).toContain('data-row-task="待确认"');
});
it('待处理行行首是标记完成的空勾，别的动作只在右键菜单里',() => {
  const t={...task('待处理',0,false),ticket_status:'waiting_user' as const,waiting_on:'blocked' as const,can_accept:true};
  const props:Parameters<typeof TasksPane>[0]={tab:'today',grouped:groupTasks([t],[]),waiting:waitingFor(groupTasks([t],[])),plans:[],eventsOf:()=>[],fresh:()=>false,incomplete:false,taskConvs:[],suggestions:[],onTake:vi.fn(),onDrop:vi.fn(),onTask:vi.fn(),onPlan:vi.fn(),onItem:vi.fn(),onChannel:vi.fn(),onSkills:vi.fn(),onConv:vi.fn(),onConvDone:vi.fn(),onAnswer:vi.fn(),onWait:vi.fn(),onDone:vi.fn(),ops:fakeOps(),onStopPlan:vi.fn()};
  const html=renderToStaticMarkup(createElement(TasksPane,props));expect(html).toContain('class="row-mark row-check" aria-label="标记为已完成"');expect(html).not.toContain('>标记为已完成</button>');expect(html).not.toContain('更多任务操作');expect(html).not.toContain('>补充说明…<');expect(html).not.toContain('>停止任务<');
});

it('任务页自己留着格式器的 dayKey 和 core 写折叠范围用的 panelDayKey 逐字一样',async () => {
  const { panelDayKey }=await import('@yuan/shared');const { dayKey }=await import('../src/schedule-text.ts');
  for (const zone of ['Asia/Shanghai','UTC','America/Los_Angeles']) for (const at of ['2026-12-12T18:00:00Z','2026-01-01T07:59:59Z','2026-03-08T10:00:00Z',Date.parse('2026-12-31T16:00:00Z')]) expect(dayKey(at,zone)).toBe(panelDayKey(at,zone));
});
it('日期分组使用 core 时区，同一结束时刻的日期不随浏览器时区改变',async () => { const { panelDayKey }=await import('@yuan/shared');expect(panelDayKey('2026-12-12T18:00:00Z','Asia/Shanghai')).toBe('2026-12-13');expect(panelDayKey('2026-12-12T18:00:00Z','UTC')).toBe('2026-12-12'); });
