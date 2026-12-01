const DEMO_SESSION_KEY = 'openstock:donation-popup:demo-shown';
const WIN_MILESTONE_KEY = 'openstock:donation-popup:last-win-milestone';

function readStorage(name, key) {
    try { return window[name].getItem(key); } catch { return null; }
}

function writeStorage(name, key, value) {
    try { window[name].setItem(key, value); } catch { /* Storage may be unavailable in private browsing. */ }
}

export function createDonationPopup() {
    const dialog = document.getElementById('donation-popup');
    if (!dialog) return { showDemo: () => {}, checkWinningTrades: () => {} };

    const title = dialog.querySelector('[data-donation-title]');
    const message = dialog.querySelector('[data-donation-message]');
    const dismissButton = dialog.querySelector('.donation-popup-close');
    const storedMilestone = Number(readStorage('localStorage', WIN_MILESTONE_KEY));
    let lastWinMilestone = Number.isInteger(storedMilestone) && storedMilestone > 0 ? storedMilestone : 0;
    let activeWinMilestone = null;
    let previousFocus = null;

    function close() {
        if (dialog.hidden) return;
        if (activeWinMilestone !== null) {
            lastWinMilestone = Math.max(lastWinMilestone, activeWinMilestone);
            writeStorage('localStorage', WIN_MILESTONE_KEY, String(lastWinMilestone));
        }
        activeWinMilestone = null;
        dialog.hidden = true;
        document.documentElement.classList.remove('donation-popup-open');
        previousFocus?.focus?.();
        previousFocus = null;
    }

    function open(nextTitle, nextMessage, winMilestone = null) {
        if (!dialog.hidden) return;
        activeWinMilestone = winMilestone;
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
        showDemo() {
            if (readStorage('sessionStorage', DEMO_SESSION_KEY)) return;
            window.setTimeout(() => {
                if (!dialog.hidden) return;
                writeStorage('sessionStorage', DEMO_SESSION_KEY, '1');
                open(
                    'Good luck. Have fun.',
                    'May your research be thoughtful, your risk well managed, and your workflow a little smoother. If OpenStock helps, a small donation supports ongoing development. Every contribution is appreciated, with no obligation.'
                );
            }, 1200);
        },
        checkWinningTrades(totalWins) {
            const count = Number(totalWins);
            if (!Number.isFinite(count) || count < 5 || dialog.hidden === false) return;
            const milestone = Math.floor(count / 5) * 5;
            if (milestone <= lastWinMilestone) return;
            open(
                'A small milestone. A small ask.',
                `Your journal now shows ${milestone} closed winning trades. Good luck, have fun, and keep your decisions grounded. If OpenStock helps you stay organized, consider supporting its continued development. Every contribution is appreciated, with no obligation.`,
                milestone
            );
        },
    };
}
