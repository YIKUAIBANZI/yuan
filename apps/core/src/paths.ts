import { join, resolve } from 'node:path';
import { expandHome } from './platform/paths.ts';

export function resolveDataDir({ flag, env, home }: {
  flag?: string;
  env: NodeJS.ProcessEnv;
  home: string;
}): string {
  const selected = flag ?? (env.YUAN_DATA_DIR || join(home, 'yuan-data'));
  return resolve(expandHome(selected, home));
}
