import { readLocal, writeLocal } from './ui-state.ts';
export const foldStorageKey = (namespace: string) => `yuan.task-panel-folds.v1:${namespace}`;
export function readPanelFolds(namespace: string): Record<string, boolean> {
  return readLocal(foldStorageKey(namespace),{},(v): v is Record<string,boolean> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => typeof x === 'boolean'));
}
export function writePanelFold(namespace: string, key: string, value: boolean, previous = readPanelFolds(namespace)): Record<string,boolean> {
  const folds = { ...previous, [key]: value }; writeLocal(foldStorageKey(namespace),folds); return folds;
}
