import { computerName, desktop } from './desktop.ts';
import { doctor } from './doctor.ts';
import { files } from './files.ts';
import { ipc } from './ipc.ts';
import { net } from './net.ts';
import { proc } from './process.ts';
import { service } from './service.ts';
import { shell } from './shell.ts';
import { vault } from './vault.ts';
import type { Platform } from '../types.ts';

export const mac: Platform = {
  info: { os: 'mac', computer: '这台 Mac', files: '访达', vault: '钥匙串', can: { sandbox: true, computer: true, transcribe: true } },
  computerName, prepareEnv: () => {}, proc, shell, files, ipc, net, vault, service, doctor, desktop,
};
