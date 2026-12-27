/** 在跑的工人此刻在干什么：core 从工人事件算，看板和元说的是同一份。 */
export type WorkerActivity = {
  /** model：等模型出字；tool：有命令在跑；retry：上游报错，工人在重试；verify：工人交了，元在核实；reconnect：断线了，元在重连。 */
  doing: 'model' | 'think' | 'write' | 'tool' | 'retry' | 'verify' | 'reconnect';
  /** 最近一次真有动静的时刻；重试不算动静。 */
  last_active_at: string;
  /** doing 是 tool、verify 时：它从什么时候开始。 */
  since?: string;
  tool?: string;
  /** doing 是 retry 时：上游怎么了、从上次有动静起报了几次。 */
  upstream?: string;
  times?: number;
};

/** 这么多分钟没动静就标出来。历史上正常的静默最长 8 分钟，过 5 分钟的 170 来单里只有 4 次。 */
const QUIET_MIN = 5;

/** 给人看的那句；stuck 是没在往前走。没有比「最近一步」更值得说的就给 null。 */
export function activityText(a: WorkerActivity, now: number): { text: string | null; stuck: boolean } {
  const minutes = (at: string) => Math.max(0, Math.floor((now - Date.parse(at)) / 60_000));
  const ran = a.since === undefined ? 0 : minutes(a.since);
  if (a.doing === 'reconnect') return { text: '连接中断，正在重连', stuck: true };
  if (a.doing === 'retry') return { text: `${a.upstream ?? '上游报错'}，第 ${a.times ?? 1} 次重试`, stuck: true };
  if (a.doing === 'verify') return { text: ran > 0 ? `核实中，已 ${ran} 分钟` : '核实中', stuck: false };
  if (a.doing === 'tool') return { text: ran > 0 ? [`已运行 ${ran} 分钟`, a.tool].filter(Boolean).join(' · ') : a.tool ?? null, stuck: false };
  const quiet = minutes(a.last_active_at);
  if (quiet >= QUIET_MIN) return { text: `${quiet} 分钟无响应`, stuck: true };
  if (quiet > 0) return { text: `等待模型 ${quiet} 分钟`, stuck: false };
  return { text: a.doing === 'think' ? '思考中' : a.doing === 'write' ? '撰写中' : null, stuck: false };
}
