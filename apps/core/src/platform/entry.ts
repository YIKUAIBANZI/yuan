import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const CORE_ENTRY = fileURLToPath(new URL('../../bin/yuan.mjs', import.meta.url));
const APP_CLI = ['yuan', 'yuan.cmd'].map((name) => fileURLToPath(new URL(`../../../../${name}`, import.meta.url)));
/** 装给别人的包里才有的启动脚本，用包里带的 node；从源码跑时是 null。 */
export const BUNDLED_CLI = APP_CLI.find((file) => existsSync(file)) ?? null;
