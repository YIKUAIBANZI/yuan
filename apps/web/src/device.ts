/** 看板开在哪种电脑的浏览器里：快捷键和滚动条看它。元跑在哪种电脑上是另一回事，见 machine.ts。 */
export const WINDOWS = /^win/i.test(navigator.platform);

/** Windows 的滚动条占宽、带箭头，这种才换成 base.css 里那套细的；浮在内容上的不动。 */
export function markScrollbars() {
  if (!WINDOWS) return;
  const probe = document.createElement('div');
  probe.style.cssText = 'position: fixed; visibility: hidden; overflow: scroll';
  document.body.append(probe);
  if (probe.offsetWidth > probe.clientWidth) document.documentElement.dataset.scrollbars = 'classic';
  probe.remove();
}
