import { createContext, useContext } from 'react';
import type { MachineInfo } from '@yuan/shared';

/** 元跑在哪种电脑上，core 随 /api/meta 给。没拿到之前、和还不给这一份的旧 core，都当 Mac。 */
export const MAC: MachineInfo = { os: 'mac', computer: '这台 Mac', files: '访达', vault: '钥匙串', can: { sandbox: true, computer: true, transcribe: true } };
export const MachineContext = createContext(MAC);
export const useMachine = () => useContext(MachineContext);
