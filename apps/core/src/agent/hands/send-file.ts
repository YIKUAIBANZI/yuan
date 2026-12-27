import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { CHANNEL_CAPS } from '@yuan/shared';
import { z } from 'zod';
import type { ToolEnv, YuanTool } from '../types.ts';
import { absolute, canRead } from './paths.ts';

const args = z.strictObject({ path: z.string().min(1) });

export function sendFileTool(env: ToolEnv): YuanTool {
  return {
    name: 'send_file',
    label: '发文件',
    description: '把一个文件随这次回复发给主人。文件要在能读的范围里。',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    async execute(_id, raw) {
      const p = args.parse(raw);
      const abs = absolute(env.hands, p.path);
      if (!canRead(env.hands, abs)) throw new Error(`发不了：${p.path} 不在能读的范围`);
      if (!statSync(abs, { throwIfNoEntry: false })?.isFile()) throw new Error(`发不了：${p.path} 不是文件`);
      env.attach(abs);
      const msg = CHANNEL_CAPS[env.turn.via].files ? `会随回复发出：${basename(abs)}` : `微信发不了文件，回复里会附上路径：${abs}`;
      return { content: [{ type: 'text' as const, text: msg }], details: undefined };
    },
  };
}
