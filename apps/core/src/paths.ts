import { join, resolve } from 'node:path';

export function resolveDataDir({ flag, env, home }: {
  flag?: string;
  env: NodeJS.ProcessEnv;
  home: string;
}): string {
  const selected = flag ?? (env.YUAN_DATA_DIR || join(home, 'yuan-data'));
  const expanded = selected.startsWith('~/') ? join(home, selected.slice(2))
    : selected === '~' ? home : selected;
  return resolve(expanded);
}
