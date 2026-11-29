// keeps #main flexible against the on-screen keyboard: --app-height always
// holds the height actually usable above the keyboard (iOS Safari reports the
// keyboard purely through the visual viewport, so dvh alone never shrinks).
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
