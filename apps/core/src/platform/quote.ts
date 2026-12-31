/** 给 sh 用的单引号。 */
export const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
