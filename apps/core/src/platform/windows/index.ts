import { computerName, desktop } from './desktop.ts';
import { doctor } from './doctor.ts';
import { prepareEnv } from './env.ts';
import { files } from './files.ts';
import { ipc } from './ipc.ts';
import { net } from './net.ts';
import { proc } from './process.ts';
import { service } from './service.ts';
import { shell } from './shell.ts';
import { vault } from './vault.ts';
import type { Platform } from '../types.ts';

export const windows: Platform = {
  info: { os: 'windows', computer: '这台电脑', files: '文件资源管理器', vault: '密钥库', can: { sandbox: false, computer: false, transcribe: false } },
  computerName, prepareEnv, proc, shell, files, ipc, net, vault, service, doctor, desktop,
};
