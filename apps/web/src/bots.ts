import { useCallback, useState } from 'react';
import type { BotPatch, BotView, BotsResponse, NewBot, ProposalState, RoutineState } from '@yuan/shared';
import { getJson } from './get-json.ts';
import type { BoardRead } from './task-thread.tsx';

export type Bots = ReturnType<typeof useBots>;

const EMPTY: BotsResponse = { bots: [], proposals: [], routines: [] };

/** bot 表、元提过的 bot、bot 提过的定时：左栏、新建卡、对话头、资料页、两种提议卡共用一份。旧 core 没有这个接口（404）时是 'missing'，不画「新建 bot」。 */
export function useBots(read: BoardRead) {
  const [data, setData] = useState<BotsResponse | 'missing' | null>(null);
  const refresh = useCallback(() => {
    void getJson<Partial<BotsResponse> & Pick<BotsResponse, 'bots'>>(read, '/api/bots').then(got => {
      // 旧 core 不给 proposals、routines。
      if (got.ok) setData({ bots: got.value.bots, proposals: got.value.proposals ?? [], routines: got.value.routines ?? [] });
      else if (got.status === 404) setData('missing');
    });
  }, [read]);
  // core 拒了就抛它那句话；成了先就地改掉这一个，bots.changed 到了再整份重读。
  const call = async (path: string, method: string, body?: unknown) => {
    const r = await read(path, { method, ...(body !== undefined && { body: JSON.stringify(body) }) }).catch(() => { throw new Error('修改失败，未连接到元'); });
    if (!r.ok) throw new Error((await r.json().catch(() => null) as { error?: string } | null)?.error ?? `修改失败（${r.status}）`);
    return r;
  };
  const edit = (f: (d: BotsResponse) => Partial<BotsResponse>) => setData(d => { const cur = typeof d === 'object' && d !== null ? d : EMPTY; return { ...cur, ...f(cur) }; });
  const put = (view: BotView) => edit(d => ({ bots: d.bots.some(b => b.id === view.id) ? d.bots.map(b => b.id === view.id ? view : b) : [...d.bots, view] }));
  // 还没读到这一条（老数据、列表没回来）也记上：卡按 id 来查，点完马上变。
  const mark = (id: string, patch: Omit<ProposalState, 'id' | 'name'> & { name?: string }) =>
    edit(d => ({ proposals: d.proposals.some(p => p.id === id) ? d.proposals.map(p => p.id === id ? { ...p, ...patch } : p) : [...d.proposals, { id, name: '', ...patch }] }));
  const markRoutine = (id: string, patch: Partial<Omit<RoutineState, 'id'>>) =>
    edit(d => ({ routines: d.routines.some(r => r.id === id) ? d.routines.map(r => r.id === id ? { ...r, ...patch } : r) : [...d.routines, { id, state: 'open', ...patch }] }));
  const at = (id: string) => `/api/bots/${encodeURIComponent(id)}`;
  const proposalAt = (id: string, act: string) => `/api/bots/proposals/${encodeURIComponent(id)}/${act}`;
  const routineAt = (id: string, act: string) => `/api/bots/routines/${encodeURIComponent(id)}/${act}`;
  const { bots: list, proposals, routines } = typeof data === 'object' && data !== null ? data : EMPTY;
  return {
    ready: typeof data === 'object' && data !== null,
    list,
    proposals,
    routines,
    refresh,
    find: (id: string) => list.find(b => b.id === id) ?? null,
    create: async (body: NewBot) => {
      const view = await (await call('/api/bots', 'POST', body)).json() as BotView;
      put(view);
      return view;
    },
    patch: async (id: string, p: BotPatch) => {
      const view = await (await call(at(id), 'PATCH', p)).json() as BotView;
      put(view);
    },
    /** 在访达里打开它的资料文件夹。 */
    openFolder: async (id: string) => { await call(`${at(id)}/folder`, 'POST', {}); },
    /** 让它现在回头看一眼：看完才回。 */
    pulseNow: async (id: string) => {
      put(await (await call(`${at(id)}/pulse/run`, 'POST', {})).json() as BotView);
    },
    approve: async (id: string) => {
      const view = await (await call(proposalAt(id, 'approve'), 'POST', {})).json() as BotView;
      put(view);
      mark(id, { name: view.name, state: 'created', conv: view.conv });
      return view;
    },
    reject: async (id: string) => {
      await call(proposalAt(id, 'reject'), 'POST', {});
      mark(id, { state: 'declined' });
    },
    addRoutine: async (id: string) => {
      const { schedule_id } = await (await call(routineAt(id, 'add'), 'POST', {})).json() as { schedule_id: string };
      markRoutine(id, { state: 'added', schedule_id });
    },
    tryRoutine: async (id: string) => {
      await call(routineAt(id, 'try'), 'POST', {});
      markRoutine(id, { tried: true });
    },
    rejectRoutine: async (id: string) => {
      await call(routineAt(id, 'reject'), 'POST', {});
      markRoutine(id, { state: 'declined' });
    },
  };
}
