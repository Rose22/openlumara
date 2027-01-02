/* -- AI GENERATED CODE (Qwen3.8-Flash-Next) :: (2026-09-17) status:reviewed
 * x-box: .boxed only when content overflows max-height, so short values
 * stay plain text and only scrollable ones get the soft background.
 */
function boxIfScrolls(el) {
  let frame = null;

  const measure = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    el.classList.toggle('boxed', el.scrollHeight > el.clientHeight + 1);
  };

  // a burst of mutations shares one frame, so it costs one layout read
  const check = () => {
    if (frame === null) frame = requestAnimationFrame(measure);
  };

  // runs after layout and before paint: measuring here costs nothing and boxes without a one-frame flash
  const ro = new ResizeObserver(measure);
  ro.observe(el);

  const mo = new MutationObserver(check);
  mo.observe(el, { childList: true, subtree: true, characterData: true });

  check();

  return () => {
    ro.disconnect();
    mo.disconnect();
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  };
}
