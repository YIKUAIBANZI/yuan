/** WebKit（Mac 壳）里，没停稳的滚动容器整段换了内容，画面那边还停在旧位置，一片空白，要滚一下才出来；这时 scrollTop 读着是对的，
 *  照原值再写也不算数。等新内容上了屏，挪 1px 再挪回来，画面才跟过来。提前一帧或换之前先归零都不管用。 */
export function resettle(el: HTMLElement) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const top = el.scrollTop;
    el.scrollTop = top > 0 ? top - 1 : 1;
    el.scrollTop = top;
  }));
}
