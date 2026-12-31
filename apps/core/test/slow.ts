/** 等多久才算没等到的倍数。Windows 上起一个进程要慢好几倍；等到就走，放宽只影响真失败时多等。 */
export const SLOW = process.platform === 'win32' ? 4 : 1;
