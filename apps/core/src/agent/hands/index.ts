import type { ToolFactory } from '../types.ts';
import { bashTool } from './bash.ts';
import { filesTools } from './files.ts';
import { sendFileTool } from './send-file.ts';
import { webTools } from './web.ts';

export const handTools: ToolFactory = (env) => [bashTool(env), ...filesTools(env), ...webTools(env), sendFileTool(env)];
