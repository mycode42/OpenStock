'use strict';

const fixture = require('./demo-smart-stocks.json');

const EASTERN_PARTS = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const DAY_MS = 86_400_000;

function easternParts(value) {
    return Object.fromEntries(EASTERN_PARTS.formatToParts(new Date(value)).map(part => [part.type, part.value]));
}

function easternDay(value) {
    const parts = easternParts(value);
    return `${parts.year}-${parts.month}-${parts.day}`;
}

function tradingDayForWeek(day) {
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    const monday = new Date(`${day}T00:00:00Z`);
    monday.setUTCDate(monday.getUTCDate() - ((weekday + 6) % 7));
    return monday.toISOString().slice(0, 10);
}

function selectRange(rows, start, end) {
    return rows.filter(row => {
        const timestamp = Date.parse(row.t);
        return timestamp >= start && timestamp <= end;
    });
}

function aggregateIntraday(rows, minutes) {
    const groups = new Map();
    for (const row of rows) {
        const parts = easternParts(row.t);
        const minuteOfDay = Number(parts.hour) * 60 + Number(parts.minute);
        const offset = minuteOfDay - 570;
        if (offset < 0 || offset >= 390) continue;
        const group = Math.floor(offset / minutes);
        const key = `${parts.year}-${parts.month}-${parts.day}:${group}`;
        const current = groups.get(key);
        if (!current) {
            groups.set(key, { ...row });
            continue;
        }
        current.h = Math.max(current.h, row.h);
        current.l = Math.min(current.l, row.l);
        current.c = row.c;
        current.v += row.v;
    }
    return [...groups.values()];
}

function aggregateWeekly(rows) {
    const weeks = new Map();
    for (const row of rows) {
        const day = easternDay(row.t);
        const key = tradingDayForWeek(day);
        const current = weeks.get(key);
        if (!current) {
            weeks.set(key, { ...row });
            continue;
        }
        current.h = Math.max(current.h, row.h);
        current.l = Math.min(current.l, row.l);
        current.c = row.c;
        current.v += row.v;
        current.t = row.t;
    }
    return [...weeks.values()];
}

function latestCompletedDaily(symbol, nowTime) {
    const series = fixture.symbols[String(symbol || '').toUpperCase()];
    if (!series) return null;
    return series.daily.filter(row => Date.parse(row.t) <= nowTime).at(-1) || null;
}

function toPoint(row) {
    return {
        price: row.c,
        recorded_at: row.t,
        open: row.o,
        high: row.h,
        low: row.l,
        close: row.c,
        volume: row.v,
    };
}

function history(symbol, range, nowValue = new Date()) {
    const normalizedSymbol = String(symbol || '').toUpperCase();
    const series = fixture.symbols[normalizedSymbol];
    if (!series || !['1d', '1w', '1mo', '1y', '5y'].includes(range)) return null;
    const nowTime = nowValue instanceof Date ? nowValue.getTime() : new Date(nowValue).getTime();
    if (!Number.isFinite(nowTime)) return null;

    const latest = latestCompletedDaily(normalizedSymbol, nowTime);
    if (!latest) return null;
    const latestTime = Date.parse(latest.t);
    let rows;
    if (range === '1d') {
        const day = easternDay(latest.t);
        rows = series.intraday_5m.filter(row => easternDay(row.t) === day && Date.parse(row.t) <= nowTime);
    } else if (range === '1w') {
        const bars = aggregateIntraday(series.intraday_5m, 30);
        rows = selectRange(bars, latestTime - 7 * DAY_MS, Math.min(nowTime, Date.parse(bars.at(-1)?.t || latest.t)));
    } else if (range === '1mo') {
        const bars = aggregateIntraday(series.intraday_5m, 60);
        rows = selectRange(bars, latestTime - 31 * DAY_MS, nowTime);
    } else if (range === '1y') {
        rows = selectRange(series.daily, latestTime - 366 * DAY_MS, nowTime);
    } else {
        const weeks = aggregateWeekly(series.daily);
        rows = selectRange(weeks, latestTime - 5 * 366 * DAY_MS, nowTime);
    }
    if (!rows?.length) return null;
    const points = rows.map(toPoint);
    const asOf = easternDay(points.at(-1).recorded_at);
    return {
        demo_mode: true,
        source: fixture.source,
        source_label: `Yahoo Finance · yfinance · through ${asOf}`,
        source_url: fixture.source_urls[normalizedSymbol],
        interval: { '1d': '5m', '1w': '30m', '1mo': '1h', '1y': '1d', '5y': '1w' }[range],
        as_of: asOf,
        points,
        start_at: points[0].recorded_at,
        end_at: points.at(-1).recorded_at,
        observed_at: new Date(nowTime).toISOString(),
        stale: false,
    };
}

function candidateBars(symbol, timestamp, chartRange) {
    const normalizedSymbol = String(symbol || '').toUpperCase();
    const series = fixture.symbols[normalizedSymbol];
    const markedAt = Date.parse(timestamp);
    if (!series || !Number.isFinite(markedAt)) return { daily_bars: [], intraday_bars: [] };
    const day = easternDay(markedAt);
    const week = tradingDayForWeek(day);
    const weekEnd = new Date(`${week}T00:00:00Z`).getTime() + 4 * DAY_MS;
    const weekEndDay = new Date(weekEnd).toISOString().slice(0, 10);
    const daily = series.daily.filter(row => easternDay(row.t) < day)
        .map(row => ({ t: row.t, h: row.h, l: row.l, c: row.c }));
    if (chartRange === '3M') {
        const dailyBar = series.daily.filter(row => easternDay(row.t) === day).at(-1);
        return {
            daily_bars: daily,
            intraday_bars: dailyBar ? [{ t: dailyBar.t, h: dailyBar.h, l: dailyBar.l, c: dailyBar.c }] : [],
            evaluation_resolution: '1D',
        };
    }
    if (chartRange === 'ALL') {
        return {
            daily_bars: daily,
            intraday_bars: series.daily.filter(row => {
                const barDay = easternDay(row.t);
                return barDay >= week && barDay <= weekEndDay;
            }).map(row => ({ t: row.t, h: row.h, l: row.l, c: row.c })),
            evaluation_resolution: '1D',
        };
    }
    const intraday = series.intraday_5m.filter(row => {
        const barDay = easternDay(row.t);
        return barDay === day;
    }).map(row => ({ t: row.t, h: row.h, l: row.l, c: row.c }));
    return { daily_bars: daily, intraday_bars: intraday, evaluation_resolution: '5Min' };
}

module.exports = { history, candidateBars, source: fixture.source };
