/** 管道里只把上游的字接过来再吐出去的命令；超时时留着它们，攒着的输出才交得回来。 */
export const FILTERS = new Set(['tail', 'head', 'grep', 'sed', 'awk', 'cut', 'sort', 'uniq', 'wc', 'tr', 'cat', 'tee']);
