function hasAlpacaCredentials(env = process.env) {
    return Boolean(String(env.ALPACA_MANUAL_API_KEY || '').trim() && String(env.ALPACA_MANUAL_API_SECRET || '').trim());
}

// The Algo Trader lives at ./algo-trader and is optional, so only the Alpaca setup is reported here.
function detectDemoSetup({ env = process.env } = {}) {
    const alpacaConfigured = hasAlpacaCredentials(env);
    const demoMode = String(env.OPENSTOCK_DEMO_MODE || '').trim() === '1';
    const baseUrl = String(env.ALPACA_MANUAL_BASE_URL || 'https://paper-api.alpaca.markets/v2').trim().replace(/\/$/, '');
    const accountMode = baseUrl === 'https://paper-api.alpaca.markets/v2' ? 'paper' : 'live';
    const setup = [];
    if (!alpacaConfigured && !demoMode) setup.push('Add Alpaca API credentials to .env');
    return {
        demo_mode: demoMode,
        setup_required: !alpacaConfigured && !demoMode,
        mode: demoMode ? 'demo' : !alpacaConfigured ? 'setup_required' : accountMode,
        account_mode: alpacaConfigured ? accountMode : null,
        setup,
        alpaca_configured: alpacaConfigured,
    };
}

module.exports = {
    detectDemoSetup,
    hasAlpacaCredentials,
};
