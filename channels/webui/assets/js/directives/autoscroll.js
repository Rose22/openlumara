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

const _autoScrollReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function autoScroll(el) {
  let isAtBottom = true;
  let pumpRaf = null;
  let pumpLast = 0;

  let lastHeight = -1;

  // cached geometry: reading scrollHeight/clientHeight forces a reflow of the
  // subtree, costlier the taller the block. refresh only on real change (dirty)
  // so a glide over a big block costs zero layouts.
  let cachedScrollH = -1;
  let cachedClientH = 0;
  let dirty = true;

  const reducedMotion = _autoScrollReducedMotion;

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
    if (dirty) {
      cachedScrollH = el.scrollHeight;
      cachedClientH = el.clientHeight;
      lastHeight = cachedScrollH;
      dirty = false;
    }
    // nothing to follow when the box does not overflow (or is display:none, where
    // both reads are 0): stop without writing. mutations re-arm the pump, so this
    // keeps non-overflowing boxes from hopping every frame
    if (cachedScrollH <= cachedClientH) {
      stopPump();
      isAtBottom = true;
      return false;
    }
    // already at the cached bottom: stop without a redundant scrollTo
    if (cachedScrollH - cachedClientH === el.scrollTop) {
      stopPump();
      checkBottom();
      return false;
    }
    const bottom = cachedScrollH - cachedClientH;
    const remaining = bottom - el.scrollTop;
    // within 2px: snap. the exponential tail from 2px down to 1px alone
    // costs ~7 frames of 60Hz scroll commits for no visible motion
    if (remaining <= 2) {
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

  // only real upward movement gives up the pump; content-shrink clamps don't
  const giveUp = () => {
    stopPump();
    checkBottom();
  };

  // coalesce scroll events into one rAF: a flick fires dozens per frame, each
  // scrollHeight/clientHeight read forcing a layout pass. one read per frame
  // caps the cost and keeps the compositor free (the listener is passive).
  let lastTop = el.scrollTop;
  let scrollScheduled = false;

  const runScroll = () => {
    scrollScheduled = false;

    const top = el.scrollTop;
    const wentUp = top < lastTop - 1;
    lastTop = top;

    if (pumpRaf !== null) {
      if (wentUp && el.scrollHeight >= lastHeight) giveUp();
      return;
    }
    checkBottom();
  };

  const onScroll = () => {
    if (scrollScheduled) return;
    scrollScheduled = true;
    requestAnimationFrame(runScroll);
  };

  const onWheel = (e) => {
    if (e.deltaY < 0) giveUp();
  };

  // a viewport resize can move clientHeight: force the next hop to remeasure
  const onResize = () => {
    dirty = true;
  };

  let touchY = null;
  const onTouchStart = (e) => {
    touchY = e.touches.length ? e.touches[0].clientY : null;
  };
  const onTouchMove = (e) => {
    if (touchY === null || !e.touches.length) return;
    if (e.touches[0].clientY - touchY > 10) {
      touchY = null;
      giveUp();
    }
  };

  el.addEventListener('scroll', onScroll, { passive: true });
  el.addEventListener('wheel', onWheel, { passive: true });
  el.addEventListener('touchstart', onTouchStart, { passive: true });
  el.addEventListener('touchmove', onTouchMove, { passive: true });

  el._autoScrollFollow = () => isAtBottom;

  const startPump = () => {
    if (reducedMotion.matches) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'instant' });
      return;
    }

    if (pumpRaf === null) {
      // seed with current time: the first hop must see a frame-sized dt
      pumpLast = performance.now();
      pumpRaf = requestAnimationFrame(pumpStep);
    }
  };

  // mutation just flags dirty; the hop remeasures at most once per frame so a
  // burst of tokens costs one reflow/frame, not one per mutation
  const observer = new MutationObserver(() => {
    dirty = true;
    if (!isAtBottom) return;
    if (pumpRaf !== null) return;

    startPump();
  });

  const onLoad = () => {
    dirty = true;
    if (!isAtBottom) return;
    if (pumpRaf !== null) return;

    startPump();
  };

  el.addEventListener('load', onLoad, true);

  observer.observe(el, { childList: true, subtree: true });
  window.addEventListener('resize', onResize, { passive: true });

  return () => {
    stopPump();
    el.removeEventListener('scroll', onScroll);
    el.removeEventListener('wheel', onWheel);
    el.removeEventListener('touchstart', onTouchStart);
    el.removeEventListener('touchmove', onTouchMove);
    el.removeEventListener('load', onLoad, true);
    window.removeEventListener('resize', onResize);
    observer.disconnect();
    if (el._autoScrollFollow) delete el._autoScrollFollow;
  };
}
