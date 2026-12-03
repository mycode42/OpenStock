'use strict';

const { SMART_SETTINGS } = require('./smart');
const { readSmartSettings } = require('./smart-settings');

const EASTERN_TIME = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23',
});
const BAR_MS = 5 * 60 * 1000;
const REFERENCE_SESSIONS = 20;
const CHART_INTERVALS = Object.freeze({ '1D': 5 * 60 * 1000, '1W': 30 * 60 * 1000, '1M': 60 * 60 * 1000 });

function stamp(value) {
    const parsed = Date.parse(value || '');
    return Number.isFinite(parsed) ? parsed : null;
}

function easternParts(value) {
    return Object.fromEntries(EASTERN_TIME.formatToParts(value).map(part => [part.type, part.value]));
}

function easternDate(value) {
    const parts = easternParts(value);
    return `${parts.year}-${parts.month}-${parts.day}`;
}

function easternMinute(value) {
    const parts = easternParts(value);
    return Number(parts.hour) * 60 + Number(parts.minute);
}

function easternInstant(year, month, day, hour) {
    const utcGuess = Date.UTC(year, month - 1, day, hour);
    const local = easternParts(new Date(utcGuess));
    const representedAsUtc = Date.UTC(Number(local.year), Number(local.month) - 1, Number(local.day), Number(local.hour), Number(local.minute));
    return utcGuess - (representedAsUtc - utcGuess);
}

function shiftedDay(year, month, day, offset) {
    const date = new Date(Date.UTC(year, month - 1, day + offset));
    return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function chartWindow(markedAt, chartRange) {
    if (CHART_INTERVALS[chartRange]) {
        return { start: markedAt, end: markedAt + CHART_INTERVALS[chartRange] };
    }
    const parts = easternParts(new Date(markedAt));
    const year = Number(parts.year);
    const month = Number(parts.month);
    const day = Number(parts.day);
    if (chartRange === '3M') {
        return { start: easternInstant(year, month, day, 4), end: easternInstant(year, month, day, 20) };
    }
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    const monday = shiftedDay(year, month, day, -((weekday + 6) % 7));
    const friday = shiftedDay(monday.year, monday.month, monday.day, 4);
    return {
        start: easternInstant(monday.year, monday.month, monday.day, 4),
        end: easternInstant(friday.year, friday.month, friday.day, 20),
    };
}

function validBar(raw, cutoff, windowEnd) {
    if (!raw || typeof raw !== 'object') return null;
    const started = stamp(raw.t);
    if (started === null) return null;
    const localMinute = easternMinute(new Date(started));
    if (localMinute < 240 || localMinute >= 1200 || started + BAR_MS > cutoff || started >= windowEnd) return null;
    const high = Number(raw.h);
    const low = Number(raw.l);
    const close = Number(raw.c);
    if (![high, low, close].every(value => Number.isFinite(value) && value > 0) || low > high) return null;
    return { started, high, low, close };
}

function sessionLocation(price, low, high) {
    if (high === low) return 0.5;
    return Math.min(1, Math.max(0, (price - low) / (high - low)));
}

function strategyParameters(addDropPct) {
    return {
        strategy_version: 'smart-pullback-research-v2',
        bar_timeframe: SMART_SETTINGS.bar_timeframe,
        reference_sessions: REFERENCE_SESSIONS,
        entry_drawdown_min_pct: Number(SMART_SETTINGS.entry_drawdown_min_pct.toFixed(6)),
        entry_drawdown_max_pct: SMART_SETTINGS.entry_drawdown_max_pct,
        session_range_location_max_pct: SMART_SETTINGS.session_range_location_max_pct,
        sideways_trim_profit_pct: SMART_SETTINGS.sideways_trim_profit_pct,
        sideways_trim_fraction_pct: SMART_SETTINGS.sideways_trim_fraction_pct,
        full_exit_profit_pct: SMART_SETTINGS.full_exit_profit_pct,
        execution_slippage_bps: SMART_SETTINGS.adverse_limit_allowance_bps,
        add_drop_from_last_buy_pct: addDropPct,
    };
}

async function evaluateDemoCandidate(root, payload, bars, now = new Date()) {
    const settings = await readSmartSettings(root);
    const symbol = String(payload?.symbol || '').trim().toUpperCase();
    const side = String(payload?.side || '').trim().toLowerCase();
    const chartRange = String(payload?.chart_range || '').trim().toUpperCase();
    const markedAt = stamp(payload?.timestamp);
    const chartPrice = Number(payload?.price);
    const result = {
        status: 'unverified',
        matches_signal: false,
        reason: 'Candidate data is incomplete.',
        evaluated_bar_at: null,
        chart_price: Number.isFinite(chartPrice) ? chartPrice : null,
        data_resolution: bars?.evaluation_resolution || '5Min',
        parameters: strategyParameters(settings.min_add_drop_from_last_buy_pct),
    };

    if (!['SPCX', 'ANT'].includes(symbol) || !['buy', 'sell'].includes(side)
        || !['1D', '1W', '1M', '3M', 'ALL'].includes(chartRange) || markedAt === null) {
        result.reason = 'Candidate symbol, side, chart range, or timestamp is invalid.';
        return result;
    }

    const window = chartWindow(markedAt, chartRange);
    const cutoff = Math.min(window.end, now.getTime());
    const intraday = (Array.isArray(bars?.intraday_bars) ? bars.intraday_bars : [])
        .map(bar => validBar(bar, cutoff, window.end))
        .filter(Boolean)
        .sort((left, right) => left.started - right.started);
    const selectedWindowBars = intraday.filter(bar => bar.started >= window.start);
    if (!selectedWindowBars.length) {
        result.reason = 'No completed Smart 5-minute bar was found in the selected chart interval.';
        return result;
    }

    const selected = selectedWindowBars.at(-1);
    const selectedAt = new Date(selected.started);
    const selectedDay = easternDate(selectedAt);
    const selectedSessionBars = intraday.filter(bar => easternDate(new Date(bar.started)) === selectedDay && bar.started <= selected.started);
    const sessionLow = Math.min(...selectedSessionBars.map(bar => bar.low));
    const sessionHigh = Math.max(...selectedSessionBars.map(bar => bar.high));
    result.evaluated_bar_at = selectedAt.toISOString();
    result.evaluated_price = selected.close;
    result.selected_bar_high = selected.high;
    result.session_range = { low: sessionLow, high: sessionHigh };

    if (side === 'buy') {
        const dailyHighs = (Array.isArray(bars?.daily_bars) ? bars.daily_bars : [])
            .flatMap(bar => {
                const at = stamp(bar?.t);
                const high = Number(bar?.h);
                if (at === null || easternDate(new Date(at)) >= selectedDay || !Number.isFinite(high) || high <= 0) return [];
                return [{ at, high }];
            })
            .sort((left, right) => left.at - right.at);
        const referenceSessions = REFERENCE_SESSIONS;
        const referenceHighs = dailyHighs.slice(-referenceSessions);
        const liveEligible = dailyHighs.length >= referenceSessions;
        result.reference_sessions_available = dailyHighs.length;
        result.reference_sessions_used = referenceHighs.length;
        result.reference_basis = liveEligible ? 'h20' : 'available_history_high';
        result.live_eligible = liveEligible;
        if (!referenceHighs.length) {
            result.reason = `No completed sessions are available; Smart needs ${referenceSessions} for H20.`;
            return result;
        }
        const anchor = Math.max(...referenceHighs.map(row => row.high));
        const drawdown = 1 - selected.close / anchor;
        const location = sessionLocation(selected.close, sessionLow, sessionHigh);
        const minimum = SMART_SETTINGS.entry_drawdown_min_pct / 100;
        const maximum = SMART_SETTINGS.entry_drawdown_max_pct / 100;
        result.reference_high = anchor;
        result.drawdown_pct = drawdown * 100;
        result.session_location_pct = location * 100;
        const matches = drawdown >= minimum && drawdown <= maximum
            && location <= SMART_SETTINGS.session_range_location_max_pct / 100;
        if (!matches) {
            const referenceName = liveEligible ? 'H20' : 'the available-history high';
            if (drawdown < minimum || drawdown > maximum) {
                result.reason = `Price is ${result.drawdown_pct.toFixed(2)}% below ${referenceName}; the active band is ${(minimum * 100).toFixed(2)}%–${(maximum * 100).toFixed(2)}%.`;
            } else if (location > SMART_SETTINGS.session_range_location_max_pct / 100) {
                result.reason = `Price is in the upper ${(100 - location * 100).toFixed(1)}% of the session range; Smart requires the lower half.`;
            } else {
                result.reason = 'The selected bar does not satisfy the active H20 pullback pattern.';
            }
            if (!liveEligible) {
                result.reason += ` Research comparison uses ${referenceHighs.length} of ${referenceSessions} available sessions; live Smart still waits for a full H20.`;
            }
            result.status = 'not_matched';
            return result;
        }
        const confidenceFloor = 1 - SMART_SETTINGS.confidence_anchor_1_price / 134;
        const confidenceFull = 1 - SMART_SETTINGS.confidence_anchor_2_price / 134;
        const confidence = confidenceFull <= confidenceFloor
            ? 1
            : Math.min(1, Math.max(0.5, 0.5 + 0.5 * (drawdown - confidenceFloor) / (confidenceFull - confidenceFloor)));
        result.status = 'matched';
        result.matches_signal = true;
        result.reason = liveEligible
            ? 'Matches the active H20 pullback band and lower-half session-range rule.'
            : `Matches the pullback band and lower-half session rule against the highest of ${referenceHighs.length} available completed sessions. Research comparison only; live Smart still requires ${referenceSessions} sessions for H20.`;
        result.confidence_pct = confidence * 100;
        return result;
    }

    const averageEntry = Number(payload?.average_entry_price);
    if (!Number.isFinite(averageEntry) || averageEntry <= 0) {
        result.status = 'needs_entry_reference';
        result.reason = 'Enter an average entry price to check the active Smart sell targets.';
        return result;
    }
    const targets = {
        sideways_trim: averageEntry * (1 + SMART_SETTINGS.sideways_trim_profit_pct / 100),
        full_exit: averageEntry * (1 + SMART_SETTINGS.full_exit_profit_pct / 100),
    };
    const allowance = 1 + SMART_SETTINGS.adverse_limit_allowance_bps / 10_000;
    const fullExit = selected.high >= targets.full_exit * allowance;
    const trim = selected.high >= targets.sideways_trim * allowance;
    result.average_entry_price = averageEntry;
    result.sell_targets = targets;
    if (fullExit) {
        result.status = 'matched';
        result.matches_signal = true;
        result.reason = 'Selected bar reaches the active full-exit target, including the existing execution allowance.';
        result.sell_signal = 'full_exit';
    } else if (trim && !Boolean(payload?.partial_trim_sold)) {
        result.status = 'matched';
        result.matches_signal = true;
        result.reason = 'Selected bar reaches the active 20% trim target, including the existing execution allowance.';
        result.sell_signal = 'sideways_trim';
    } else if (trim) {
        result.status = 'not_matched';
        result.reason = 'The trim target was reached, but this candidate marks the trim as already taken.';
    } else {
        result.status = 'not_matched';
        result.reason = 'Selected bar does not reach either active Smart sell target.';
    }
    return result;
}

module.exports = { evaluateDemoCandidate };
