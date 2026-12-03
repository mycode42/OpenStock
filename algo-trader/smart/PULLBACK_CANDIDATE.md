# Smart SPCX confidence-sized pullback candidate

Status: active Smart paper-account candidate. `smart.runner` evaluates completed 5-minute bars and submits limit orders only to the separately verified Smart Alpaca paper account. `smart.broker` rejects every non-paper endpoint.

## Regime premise

The strategy accepts the user's long-term positive-drift assumption as an explicit prior. It does not treat that assumption as a forecast established by the available six months of trading history. It stays long-only and does not block an entry because the recent 20-session trend is negative.

## Reference and buy rules

1. At each session, calculate `H20`, the highest high from the previous 20 completed sessions. Freeze it for the active correction cycle.
   The chart-pair research check may compare a younger symbol against its available completed sessions, up to 20. It labels that partial-history basis and cannot make the live Smart entry eligible or support a live setting change.
2. A completed 5-minute bar qualifies when its close is 6.716% to 26.61% below `H20`, and its close is in the lower half of that session's running high-low range. Confidence reaches its maximum at the $110 example and stays capped through the 26.61% entry ceiling.
3. Convert the user examples into relative drawdown levels, using `H20 = $134` as the illustration: a price of $125 is a 6.716% pullback and $110 is a 17.910% pullback. The levels therefore adapt as the stock price changes.
4. Target invested cost basis is 30% of free cash at cycle start at the $125 example, increasing linearly to 90% at the $110 example. A $100,000 cycle therefore targets $30,000 at the first level and $90,000 total at the deeper level. If the first $30,000 was already invested, the next buy targets the difference, capped by available cash and the 90% cycle budget.
5. The Smart multi-factor composite provides a non-vetoing size tilt of up to 10% at intermediate confidence. It does not change the $125 or $110 example amounts and cannot suppress a signal.
6. After a fill, the next valid H20 signal can add or rebuy as soon as its close reaches the configured dip from the last buy fill (2% by default). There is no session wait. Research may propose a lower dip from a matched chart pair when daemon history supports it; applying that proposal requires the order token. Use the current ask, subject to the existing 25 bp signal-price limit. The current cost basis cannot exceed 90% of cycle-start free cash, leaving at least 10% reserved.
7. Paper entries require a fresh two-sided quote, a spread no wider than 1%, and an ask no more than 25 bp above the signal close. Each order is a day limit order with extended-hours eligibility, capped at $100,000 notional.

## Sell rules

- If price reaches 5% above the position's weighted average entry during any eligible trading session, sell the entire remaining position.
- Otherwise, when price reaches 1% above weighted average entry, sell 20% of the shares once and keep holding the rest. The returned cash can fund a later buy if the pullback and add rules qualify.
- There is no forced loss exit. The cycle can remain open until a later sell condition is met.
- Historical replay requires a 25 bp candle-high cushion before treating a profit target as filled; it sells at the target limit and gives the 5% full-exit target priority if one bar reaches both sell levels.

## Post-win sizing decision

Decision: keep the post-win size throttle off in the candidate default. Valid H20 buys continue at their normal confidence-based size after profitable cycles. The optional caution multiplier remains available for comparison, but the replay showed no improvement in return or drawdown.

For the chart study only, a successful cycle is an evening reference price followed by a +2% target touch during the first 20 minutes after the next U.S. open. A touch is an OHLC proxy, not a confirmed fill. After two consecutive touches, the study checks valid H20 buy signals during the next five U.S. sessions. The +2% event tag is not an operational sell rule; the active candidate sells 20% at +1% or exits fully at +5% at any eligible hour.

The optional comparison starts each qualifying buy tranche at 50% of its normal H20 confidence-based target allocation, then scales toward full size as either the drop from the post-win peak reaches its configured threshold or the configured number of U.S. sessions passes. Its 90% cycle cap still applies:

Size multiplier = minimum + (1 - minimum) × max(clamp(drawdown / drop threshold), clamp(sessions elapsed / time threshold))

The research sweep compares 25%, 50%, and 75% starting floors; 5%, 10%, 15%, 20%, and 25% drop thresholds; and three-, four-, and five-session ramps. A 5% drop restored full size in 4 of the 9 H20 signal windows. The observed declines at those signals were 1.9%–6.8%; a 25% drop was not reached.

The Trade Republic 10-minute archive contains 121 evening-to-open reference pairs and 38 +2% opening target touches. It has 10 two-win windows after excluding the initial 20-session H20 warm-up; the H20 pullback condition appeared in 9 within five sessions. Windows overlap and do not represent independent portfolio trades. Under the optional 50% floor / 10% drop / four-session setting, the mean multiplier at those nine signals was 0.75, corresponding to an average modeled allocation of about $30,700 per $100,000 of free cash versus $42,600 without the throttle. The one-minute archive has only two complete two-win windows, both with an H20 signal, so it is a limited resolution check rather than independent validation.

The accompanying chart compares each post-streak session's low, high, and close with the evening quote held in cash after the second target touch. Across the 10 windows, the first following session's low was a median 2.7% below that quote; within five sessions the median lowest low was 4.1% below, with one window reaching 14.7% below. This supports using a size ramp and keeping cash available, but the overlapping, small sample does not establish that a profitable dip reliably follows two wins. TIB candles do not provide executable historical bid/ask depth.

The chart study remains descriptive evidence, separate from the active entry and exit rules. The candidate now runs on the isolated Smart paper account. The candle-based replay approximates fills and fees; it does not replace review of actual paper executions or out-of-sample evaluation.

## Position-level replay using the candidate sell rules

The stored OpenStock Alpaca SIP 5-minute replay starts with $100,000 cash and no inherited position. It preserves the former candidate rules: a one-session add wait, 20% partial sale at +1%, full sale at a +5% regular-session opening spike, and holds through missed targets. It does not model the active immediate-add or extended-hours rules. A completed full close only counts toward the two-win state when its realized P&L after estimated fees is positive; partial trims do not count. Entries use the intraday H20 signal and next-bar limit approximation, so this replay does not reproduce the separate 21:00 Berlin evening-entry cycle.

On June 12 through November 30, the no-caution candidate ended at $107,576 (7.576% return) with 16.692% maximum marked drawdown. The default 50% / 10% / four-session caution version ended at $107,563 (7.563%) with 16.694% drawdown. It detected three two-win states, but only one buy was actually reduced, to an 0.8702 multiplier; the next add returned to full size after the pullback crossed 10%. The faster 5% / three-session setting reduced no buys. The slower 25% / five-session setting reduced three buys and ended at $107,253 (7.253%) with 16.696% drawdown. This short in-sample replay does not show a return or drawdown improvement from the caution rule.

The default replay ended with one simulated open position: 696 shares, $151.14 average cost, and approximately -$9,430 unrealized P&L after estimated immediate liquidation costs at the November 30 close. The positive account return came from realized gains on earlier cycles offset by this open loss. That is why closed-trade win rate is not a useful success measure here.

The replay uses a 25 bp adverse execution allowance and candle-high target cushion, plus an estimate of SEC, FINRA TAF, and CAT pass-through fees. It has no historical bid/ask quotes or queue position, so target fills remain optimistic proxies. Alpaca's current fee schedule can vary by account arrangement. The replay is still historical and in-sample; paper fills and results are recorded separately by the active Smart runner.

## Replay limits

The replay uses OpenStock's split-adjusted Alpaca SIP 5-minute bars in regular U.S. hours and about six months of post-IPO data. Entries use next-bar limits; sells are estimated from candle highs rather than quote-by-quote market depth. It assumes zero commission and estimates pass-through fees. It reflects the former session wait and opening-hour exit rules, so its results are not an estimate of the active candidate. This is a historical simulation, not a live paper-account run or proof of a five-year rising regime.

The candidate logic is in `pullback_candidate.py`; `pullback_replay.py` loads the bounded market-bar slice read-only and never calls a broker. The machine-readable replay summary is in `research/position_replay.json`. The production runner now evaluates entries once per completed 5-minute bar and checks profit exits every minute from 04:00 to 20:00 ET on weekdays, using Alpaca's calendar for holidays and early closes. Paper fills will differ from the OHLC replay and will be shown separately in Smart account history.
