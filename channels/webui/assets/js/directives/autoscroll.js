/* x-auto-scroll: bottom-following autoscroll.
 * Pure JS lerp pump: every rAF hop moves scrollTop itself by a fixed
 * fraction of the remaining gap (behavior: instant) - all easing is our
 * own exponential decay.
 * knobs, read fresh per hop (tweak live from the console; shared with
 * stores/ui.js, first file to load initialises):
 *   AUTOSCROLL_DAMP     gap fraction closed per hop at 60Hz (1 = teleport)
 *   AUTOSCROLL_PUMP_MS  hop throttle (0 = every frame; raising it means
 *                       DAMP must rise to keep overall speed)
 */
window.AUTOSCROLL_DAMP ??= 0.1;
window.AUTOSCROLL_PUMP_MS ??= 0;

function autoScroll(el) {
  let isAtBottom = true;
  let pumpRaf = null;
  let pumpLast = 0;

  let lastHeight = -1;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  const checkBottom = () => {
    const threshold = 50; // px tolerance
    isAtBottom = (el.scrollHeight - el.scrollTop - el.clientHeight) < threshold;
  };

  const stopPump = () => {
    if (pumpRaf !== null) {
      cancelAnimationFrame(pumpRaf);
      pumpRaf = null;
    }
  };

  // convert DAMP (60Hz reference) by actual frame time so on-screen speed
  // is identical at any refresh rate; dt capped so stalls converge in one hop
  const dampFor = (dt) => {
    const base = window.AUTOSCROLL_DAMP;
    if (base >= 1) return 1;
    return 1 - Math.pow(1 - base, Math.min(dt, 100) / (1000 / 60));
  };

  // one hop: close dampFor(dt) of the remaining gap; false once arrived
  const pumpHop = (dt) => {
    const bottom = el.scrollHeight - el.clientHeight;
    const remaining = bottom - el.scrollTop;
    if (remaining <= 1) {
      el.scrollTo({ top: bottom, behavior: 'instant' });
      stopPump();
      checkBottom();
      return false;
    }
    el.scrollTo({ top: el.scrollTop + remaining * dampFor(dt), behavior: 'instant' });
    return true;
  };

  // rAF driver, throttled by AUTOSCROLL_PUMP_MS; dt from rAF timestamps
  const pumpStep = (now) => {
    const dt = now - pumpLast;
    if (dt >= window.AUTOSCROLL_PUMP_MS) {
      pumpLast = now;
      if (!pumpHop(dt)) {
        pumpRaf = null;
        return;
      }
    }
    pumpRaf = requestAnimationFrame(pumpStep);
  };

  // user input wins: give up the pump; onScroll resumes bottom-tracking
  const giveUp = () => {
    stopPump();
    el.removeEventListener('wheel', giveUp);
    el.removeEventListener('touchstart', giveUp);
  };

  let lastTop = el.scrollTop;

  const onScroll = () => {
    const top = el.scrollTop;
    const userScrolledUp = top < lastTop - 1;
    lastTop = top;

    if (pumpRaf !== null) {
      if (userScrolledUp) {
        giveUp();
        checkBottom();
      }
      return;
    }
    checkBottom();
  };

  el.addEventListener('scroll', onScroll);

  const observer = new MutationObserver(() => {
    if (!isAtBottom) return;

    const height = el.scrollHeight;
    if (height === lastHeight && pumpRaf === null) return;
    lastHeight = height;

    if (reducedMotion.matches) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'instant' });
      return;
    }

    if (pumpRaf === null) {
      el.addEventListener('wheel', giveUp, { passive: true });
      el.addEventListener('touchstart', giveUp, { passive: true });
      // seed with current time: the first hop must see a frame-sized dt
      pumpLast = performance.now();
      pumpRaf = requestAnimationFrame(pumpStep);
    }
  });

  observer.observe(el, { childList: true, subtree: true });

  return () => {
    stopPump();
    el.removeEventListener('wheel', giveUp);
    el.removeEventListener('touchstart', giveUp);
    el.removeEventListener('scroll', onScroll);
    observer.disconnect();
  };
}
