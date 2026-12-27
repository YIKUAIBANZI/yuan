// 注意力折算：四类动作乘权重得分钟。现在是占位权重，只用来调通管道，不出结论；
// P0 退出前按录屏掐表拟合，写进 eval/attention-weights.yaml 预登记后替换这里。
export type AttentionKind = 'type' | 'read' | 'confirm' | 'switch' | 'view';
export type AttentionRaw = Record<AttentionKind, number>;

export const ATTENTION_WEIGHTS: AttentionRaw = { type: 1 / 60, read: 1 / 400, view: 1 / 400, confirm: 0.25, switch: 1 };

export const emptyAttention = (): AttentionRaw => ({ type: 0, read: 0, confirm: 0, switch: 0, view: 0 });

export function attentionMinutes(raw: AttentionRaw): number {
  return (Object.keys(ATTENTION_WEIGHTS) as AttentionKind[]).reduce((sum, kind) => sum + ATTENTION_WEIGHTS[kind] * raw[kind], 0);
}
