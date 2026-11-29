// keeps #main above the on-screen keyboard: iOS reports it only via the visual
// viewport, so dvh alone never shrinks; --app-height holds the usable height.
const updateAppHeight = () => {
    const vv = window.visualViewport;

    let height = window.innerHeight;
    if (vv) {
        const extra = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
        height = Math.max(150, Math.round(window.innerHeight - extra));
    }

    document.documentElement.style.setProperty('--app-height', `${height}px`);
};

updateAppHeight();

if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', updateAppHeight);
    window.visualViewport.addEventListener('scroll', updateAppHeight);
}

window.addEventListener('resize', updateAppHeight);
