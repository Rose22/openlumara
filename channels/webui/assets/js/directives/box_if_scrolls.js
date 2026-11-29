/* -- AI GENERATED CODE (Qwen3.8-Flash-Next) :: (2026-09-17) status:reviewed
 * x-box: .boxed only when content overflows max-height, so short values
 * stay plain text and only scrollable ones get the soft background.
 */
function boxIfScrolls(el) {
  const check = () => {
    el.classList.toggle('boxed', el.scrollHeight > el.clientHeight + 1);
  };

  const ro = new ResizeObserver(check);
  ro.observe(el);

  const mo = new MutationObserver(check);
  mo.observe(el, { childList: true, subtree: true, characterData: true });

  check();

  return () => {
    ro.disconnect();
    mo.disconnect();
  };
}
