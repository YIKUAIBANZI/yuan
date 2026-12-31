import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

/** 这一下按键归输入法：选词时的回车、Esc、方向键只管选词，谁也不许当成提交或取消。
 *  WebKit（Mac 壳）在选词那一下之前就报组字结束了，isComposing 是 false，只剩 keyCode 229 认得出。 */
export const imeKey = (e: ReactKeyboardEvent | KeyboardEvent): boolean => ('nativeEvent' in e ? e.nativeEvent : e).isComposing || e.keyCode === 229;
