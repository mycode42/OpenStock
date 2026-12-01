const DEMO_PAGE_COUNT_KEY = 'openstock:donation-popup:demo-page-changes';
const PRODUCTION_PAGE_COUNT_KEY = 'openstock:donation-popup:production-page-changes';

function readStorage(name, key) {
    try { return window[name].getItem(key); } catch { return null; }
}

function writeStorage(name, key, value) {
    try { window[name].setItem(key, value); } catch { /* Storage may be unavailable in private browsing. */ }
}

export function createDonationPopup() {
    const dialog = document.getElementById('donation-popup');
    if (!dialog) return { setMode: () => {}, pageChanged: () => {} };

    const title = dialog.querySelector('[data-donation-title]');
    const message = dialog.querySelector('[data-donation-message]');
    const dismissButton = dialog.querySelector('.donation-popup-close');
    let demoMode = null;
    let counterStorage = null;
    let counterKey = null;
    let pageChangeCount = 0;
    let previousFocus = null;

    function close() {
        if (dialog.hidden) return;
        dialog.hidden = true;
        document.documentElement.classList.remove('donation-popup-open');
        previousFocus?.focus?.();
        previousFocus = null;
    }

    function open(nextTitle, nextMessage) {
        if (!dialog.hidden) return;
        title.textContent = nextTitle;
        message.textContent = nextMessage;
        previousFocus = document.activeElement;
        dialog.hidden = false;
        document.documentElement.classList.add('donation-popup-open');
        window.requestAnimationFrame(() => dismissButton?.focus());
    }

    dialog.addEventListener('click', event => {
        if (event.target.closest('[data-donation-dismiss]')) close();
    });
    document.addEventListener('keydown', event => {
        if (dialog.hidden) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            close();
            return;
        }
        if (event.key !== 'Tab') return;
        const focusable = [...dialog.querySelectorAll('a[href], button:not([disabled])')];
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    });

    return {
        setMode(isDemoMode) {
            const nextDemoMode = isDemoMode === true;
            if (demoMode === nextDemoMode && counterStorage) return;
            demoMode = nextDemoMode;
            counterStorage = demoMode ? 'sessionStorage' : 'localStorage';
            counterKey = demoMode ? DEMO_PAGE_COUNT_KEY : PRODUCTION_PAGE_COUNT_KEY;
            const storedCount = Number(readStorage(counterStorage, counterKey));
            pageChangeCount = Number.isInteger(storedCount) && storedCount >= 0 ? storedCount : 0;
        },
        pageChanged() {
            if (demoMode === null || !dialog.hidden) return;
            const storedCount = Number(readStorage(counterStorage, counterKey));
            if (Number.isInteger(storedCount) && storedCount >= 0) pageChangeCount = Math.max(pageChangeCount, storedCount);
            pageChangeCount += 1;
            const interval = demoMode ? 6 : 24;
            if (pageChangeCount < interval) {
                writeStorage(counterStorage, counterKey, String(pageChangeCount));
                return;
            }
            pageChangeCount = 0;
            writeStorage(counterStorage, counterKey, '0');
            open(
                'Good luck. Have fun.',
                'May your research be thoughtful, your risk well managed, and your workflow a little smoother. If OpenStock helps, a small donation supports ongoing development. Every contribution is appreciated, with no obligation.'
            );
        },
    };
}
