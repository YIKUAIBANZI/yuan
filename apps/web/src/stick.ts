/** 贴底跟随的下一个状态。往上翻了哪怕一点就松开，往下回到底边附近才重新贴住；
 *  scrollTop 变小但人还在底上（内容变短被夹回来、橡皮筋回弹）不算翻走。 */
export function nextPinned(pinned: boolean, up: boolean, fromBottom: number, slack: number): boolean {
  if (up) return fromBottom > 1 ? false : pinned;
  return fromBottom < slack;
}
