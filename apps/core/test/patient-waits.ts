import { vi } from 'vitest';
import { SLOW } from './slow.ts';

// vi.waitFor 默认只等 1 秒，机器忙时不够，配置里又改不了。等到就走，放宽只影响真失败时多等。
const wait = vi.waitFor;
vi.waitFor = (check, options) => wait(check, typeof options === 'number' ? options : { timeout: 15_000 * SLOW, ...options });
