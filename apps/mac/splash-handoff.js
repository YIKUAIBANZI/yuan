/* global document, matchMedia, innerWidth, innerHeight, requestAnimationFrame, performance */
// 导航已结束，等 React 放好头像。没有元头像的页面沿用样片的原地淡出。
(() => {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const actor = document.createElement('div');
  actor.innerHTML = '__ACTOR__';
  actor.style.cssText = 'position:fixed;left:calc(50% - 56px);top:calc(50% - 75px);width:112px;height:112px;pointer-events:none;z-index:10000';
  document.body.append(actor);
  const start = performance.now();
  function land() {
    const target = document.querySelector('.who-main .yuan-av-id');
    const box = target?.getBoundingClientRect();
    if (!box?.width) {
      if (performance.now() - start < 300) return requestAnimationFrame(land);
      actor.animate([{ opacity: 1 }, { opacity: 0 }], 180).onfinish = () => actor.remove();
      return;
    }
    const dx = box.left + box.width / 2 - innerWidth / 2;
    const dy = box.top + box.height / 2 - innerHeight / 2 + 19;
    const scale = box.width / 112;
    const direction = dx >= 0 ? 1 : -1;
    const flight = actor.animate([
      { transform: 'translate(0, 0) scale(1)', easing: 'ease-out' },
      { transform: 'translate(0, 4px) scale(1.045, .955)', offset: .24, easing: 'ease-in' },
      { transform: `translate(${dx / 2 - direction * 24}px, ${dy / 2 - 34}px) scale(${scale + (1 - scale) / 8}) rotate(${direction * 7}deg)`, offset: .62, easing: 'ease-out' },
      { opacity: 1, offset: .85 },
      { transform: `translate(${dx}px, ${dy}px) scale(${scale})`, opacity: 0 },
    ], 460);
    actor.querySelector('[data-p="shade"]').animate([{ opacity: 1 }, { opacity: 0 }], { duration: 110, delay: 110, fill: 'forwards' });
    target.animate([{ opacity: 0 }, { opacity: 0, offset: .8 }, { opacity: 1 }], 460);
    flight.onfinish = () => actor.remove();
  }
  land();
})();
