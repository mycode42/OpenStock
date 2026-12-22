const CONSENT_KEY = 'openstock.adsenseConsent';
const ADSENSE_SRC = 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-8991457323732240';

function storedConsent() {
    try { return localStorage.getItem(CONSENT_KEY); } catch { return null; }
}

function saveConsent(value) {
    try { localStorage.setItem(CONSENT_KEY, value); } catch { /* private mode still withholds the script */ }
}

export function loadAdSense() {
    if (document.querySelector(`script[src="${ADSENSE_SRC}"]`)) return;
    const script = document.createElement('script');
    script.async = true;
    script.src = ADSENSE_SRC;
    script.crossOrigin = 'anonymous';
    document.head.appendChild(script);
}

export function mountAdSenseConsent() {
    if (document.documentElement.dataset.demo !== '1') return;
    const banner = document.getElementById('adsense-consent');
    const consent = storedConsent();
    if (consent === 'granted') {
        loadAdSense();
        if (banner) banner.hidden = true;
        return;
    }
    if (!banner) return;
    banner.hidden = false;
    banner.querySelector('[data-adsense-accept]')?.addEventListener('click', () => {
        saveConsent('granted');
        banner.hidden = true;
        loadAdSense();
    });
    banner.querySelector('[data-adsense-decline]')?.addEventListener('click', () => {
        saveConsent('denied');
        banner.hidden = true;
    });
}
