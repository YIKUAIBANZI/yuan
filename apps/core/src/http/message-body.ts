// POST /api/messages 的请求体。一栏一个 schema：哪栏先查、查不过回什么由接口定（重发同一句时后面的栏不再看）。
// 长度用 refine 按 .length 数：zod 的 max 按码点数，会把表情放宽一倍。
import { z } from 'zod';
import { ABOUT_KINDS } from '@yuan/shared';

const atMost = (max: number) => z.string().refine((s) => s.length <= max);
/** 不能全是空白，去掉首尾后给出。 */
const word = (max: number) => atMost(max).refine((s) => s.trim() !== '').transform((s) => s.trim());
const count = z.number().refine((n) => Number.isInteger(n) && n >= 0);
const at = { offset: count, length: count };
// 命令参数、指派和技能都是从正文里切出来的：正文有总长的上限，这里不再另设长度和个数，不然正文能发的话会被这一栏拒掉。
const entity = z.discriminatedUnion('type', [
  z.object({ type: z.literal('command'), ...at, name: word(80), args: z.string().optional() }),
  z.object({ type: z.literal('skill'), ...at, name: word(80) }),
  z.object({ type: z.literal('mention'), ...at, target: word(80), target_kind: z.enum(['bot', 'worker']), model: word(120).optional(), effort: word(40).optional() }),
]);
const id = z.string().regex(/^[^\s\p{Cc}]{1,200}$/u);

/** 整个请求体只要是个对象（数组也算，里面自然什么栏都没有）。 */
export const messageBody = z.custom<Record<string, unknown>>((v) => !!v && typeof v === 'object');
export const messageFields = {
  text: z.string().default(''),
  files: z.array(z.unknown()).default([]),
  folders: z.array(z.string()).default([]),
  client_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  thread_id: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/).optional(),
  conv: z.string().optional(),
  reply_to: id.optional(),
  about: z.object({ kind: z.enum(ABOUT_KINDS), id, title: atMost(500) }).optional(),
  entities: z.array(entity).optional(),
};
