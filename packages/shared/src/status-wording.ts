// 汇报里说一张票走到哪的那几句。core 照这里说，看板照这里认（换成短的结论句）：改说法、加说法只改这里。
export const STATUS_SAYS = {
  paused: '已暂停', pausing: '正在暂停', delegating: '工人提了问题，元在看', stopping: '停止请求已记录，尚未确认',
  question: '工人在问你问题，等你回答', steer_lost: '没等到工人停下，补充没转到；把补充再说一遍就接着做，也可以停止', blocked: '卡住了：核实或运行受阻，等你处理',
  delivered: '交付了', done: '完成了', failed: '失败了', cancelled: '已确认停止', ended: '已结束，还没核实结果',
  unknown: '工人状态未知', open: '等待开工', running: '在执行',
} as const;
export type StatusSaid = keyof typeof STATUS_SAYS;

/** 停在核实：卡住的几条在句子里用「；」隔开，别的句子后面的「；」是补充。 */
export const stuckSays = (why: readonly string[]) => `停在核实：${why.join('；')}，等你处理`;
export const STUCK_SAID = /^停在核实：[\s\S]+?，等你处理/;
/** 额度那句是工人适配器写的，各家不一样，都带这几个字。 */
export const QUOTA_OUT = '额度用完';
