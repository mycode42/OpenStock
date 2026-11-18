# Options sleeves

The options implementation is an additional sleeve. Existing stock strategies
remain under the Algo coordinator; options orders use the dedicated
`ALPACA_OPTIONS_*` paper credentials and fixed Alpaca paper API URL. The options
sleeve shares the Equity paper account: `ALPACA_OPTIONS_ACCOUNT_ID` must equal
`ALPACA_EQUITY_ACCOUNT_ID`. Its risk is sized on a fixed share of that account
(`sleeve.account_share`, 30%); the Equity book keeps the rest of the cash.

## Modules and data flow

| Module | Responsibility |
| --- | --- |
| `options/models.py` | Contracts, legs, structures, signals, positions, orders, fills, Greeks, and portfolio risk summaries |
| `options/structures.py` | Vertical spreads, iron condors, long straddles/strangles, protective puts, collars, and signed package pricing |
| `options/pricing.py` | Black-Scholes, CRR American pricing, finite-difference Greeks, and IV solving |
| `options/data.py` | Provider protocol plus Alpaca, historical chain snapshot, and model IV-surface implementations |
| `options/risk.py` | Cross-account delta, gamma, vega, theta, defined-loss, buying-power, assignment, and stress checks |
| `options/assignment.py` | Basic American early-exercise/assignment heuristic for replay |
| `broker/options.py` | Options-only Alpaca adapter; order URLs default to paper; a live URL needs `ALPACA_ALLOW_LIVE=1`; each order is capped at $100,000 |
| `options/paper.py` | Independent paper scan, order intent, reconciliation, and per-account journal |
| `options/daemon.py` | Market-hours scans using the same account lock and paper risk path |
| `strategies/options/vrp.py` | Rule-based SPY IV-versus-realized-volatility iron condor |
| `strategies/options/llm_driven.py` | LLM briefing signals expressed as defined-risk debit spreads |
| `strategies/options/directional_overlay.py` | Frozen equity signal expressed as a defined-risk debit vertical |
| `options/research/` | Separate options search, purged walk-forward validation, costs, assignment, and reports |

`OptionSignal.desired_positions` gives each leg's signed target contracts and
delta, gamma, vega, theta, and multiplier. The equity coordinator reads the
published options delta-notional snapshot into its gross/net exposure book.
Before an options order, `PortfolioRiskManager` rebuilds exposure from the
options contracts in the shared account, sized on the options sleeve budget, then checks Greek, stress, assignment,
margin, and defined-loss limits together. Configurable regime weights scale the
per-trade risk budget; delta, gamma, vega, and negative theta each have separate
portfolio limits.

## Run the paper route

The `.env` file needs the Equity credentials, `ALPACA_EQUITY_API_KEY`,
`ALPACA_EQUITY_API_SECRET`, and `ALPACA_EQUITY_ACCOUNT_ID`. The options sleeve uses
them by default. If `ALPACA_OPTIONS_*` is set, it must name the same account. The
route verifies that the account is active and paper, and it does not support live URLs.

```sh
# Read account data and produce/log a dry-run decision; no order is submitted
poetry run python -m options.paper

# Submit only approved orders to Alpaca's paper endpoint
poetry run python -m options.paper --submit

# Run a market-hours loop; omit --submit for a dry-run daemon
poetry run python -m options.daemon --submit
```

The packaged defaults are in `options/config.default.json`. Copy that file to
`data/options/config.json` to adjust DTE windows, IV-RV thresholds, contract
limits, quote filters, risk limits, and cost assumptions without editing code.
Regime risk multipliers can disable a sleeve with `0`, reduce or increase its
trade risk with values below or above `1`, and default to disabled for an
unknown regime. The paper runner also stops new entries after the configured
combined-account daily loss limit is reached.
`ALPACA_OPTIONS_FEED` can select `opra` or `indicative`; the default is OPRA.
The runner rejects stale or one-sided option quotes. Alpaca documents OPRA as
the consolidated feed and indicative data as a delayed, modified derivative
([market-data details](https://docs.alpaca.markets/us/docs/historical-option-data),
[option snapshots](https://docs.alpaca.markets/us/reference/optionchain)).
The systemd unit scans every 15 minutes during regular US hours, starts 10
minutes after the open, and stops opening new trades 15 minutes before close.
It submits orders only to the separate Alpaca paper endpoint.

The dedicated options research runner is separate from equity equity_research:

```sh
poetry run python -m options.research --strategy vrp --data data/options/research/chains.jsonl
```

See `docs/options_research.md` for the point-in-time chain format, purged
walk-forward protocol, execution assumptions, and report artifacts.

Each account gets private JSONL streams for order intents/responses, fills,
position Greeks, assignment activities, decisions, and daily risk summaries in
`data/options/accounts/<account-hash>/`. The coordinator's small shared exposure
read model is `data/options/risk_snapshot.json`.

## Initial strategy rules

- VRP uses SPY options with 25–45 DTE by default. It compares ATM IV against
  annualized realized volatility, requires an approved regime, then selects a
  1:1 defined-risk iron condor from short-delta and wing-delta bands.
- LLM-driven options consume the fresh point-in-time briefing produced by the
  existing llm-driven LLM strategy. A `buy` recommendation becomes a call
  debit spread and a `sell` recommendation becomes a put debit spread. The
  options expression does not require or generate the legacy scheduled-event
  calendar, and it does not invoke or optimize the LLM core.
- The directional overlay scans its configured `underlyings`, which defaults
  to the full 24-symbol Algo portfolio universe. It expresses each fresh,
  eligible Algo `buy` or `short` signal as a call or put debit vertical. Its
  per-sleeve daily cap is 24; the shared options limits still cap entries at 10
  per day and open structures at four.
- Each strategy produces one contract before risk sizing. Sizing then uses the
  options sleeve equity (a share of the shared account), maximum loss, estimated costs, current positions,
  combined stock/options delta, Greek limits, stress scenarios, assignment
  shares, and broker buying power.

## Assumptions and limits

- Current live-chain Greeks are calculated from quoted IV with a fast
  Black-Scholes approximation. The CRR lattice supplies American prices/Greeks
  for model work. Historical/modeled runs can inject an IV surface and closes;
  the real underlying-specific surface, borrow curve, discrete dividends, and
  exchange-specific early-exercise probabilities still need vendor data.
- Commissions default to $0.65 per option leg and contract. Slippage per leg is
  `slippage_fraction_of_spread` (default 0.5) times the quoted bid-ask spread
  times 100 per contract, floored at `slippage_per_contract_usd` ($5) and capped
  at `max_slippage_per_contract_usd` ($25). Live limit prices, risk cost
  estimates, and research fills all use `options/costs.py`. Position-management
  exit limits still use the flat floor because those paths only see broker
  positions, not leg quotes. These are conservative editable estimates, not a
  statement of Alpaca's current fee schedule or a guarantee of paper fills.
- Dividend yields are the trailing 12-month sum of Alpaca cash dividends (ex-dates
  in the last 365 days) divided by the latest close. Symbols Alpaca cannot price
  fall back to yfinance `trailingAnnualDividendYield`, then to the per-symbol
  config map, then to the scalar `dividend_yield` (0.015) as a last resort. Live
  values are cached in `data/options/market_inputs.json`. Research reads the dated
  snapshot named by `execution.dividend_snapshot_path` and never calls the network.
- Vendor vega and rho are per 1% move and vendor theta is per day. This was checked
  against Black-Scholes on six SPY snapshots (vega and rho ratio 0.0100, theta ratio
  0.996-1.023), and the model multiplies them by 100 accordingly.
- Early assignment simulation flags short American options near expiry or
  short calls whose extrinsic value is below a configured dividend. It is a
  deterministic risk warning; the broker's clearing process remains authoritative.
- Vertical spreads, iron condors, straddles, and strangles route as a single
  MLeg limit order. Alpaca requires options-level approval for spreads and
  supports MLeg on paper ([options trading](https://docs.alpaca.markets/us/docs/options-trading),
  [MLeg orders](https://docs.alpaca.markets/us/docs/options-level-3-trading)).
- Protective puts and collars route as option orders backed by shares already
  held in the options account. The stock is not part of the option order, so
  manual stock changes after entry can alter coverage and need reconciliation.
- Automatic stop/roll policy for an open options structure is not part of this
  first paper runner. It reconciles existing positions, blocks duplicate/open
  orders, logs marks and assignment activity, and reserves risk through expiry.
  Alpaca may automatically exercise in-the-money contracts at expiry, so review
  the expiry policy before scheduling unattended submissions
  ([exercise and assignment](https://docs.alpaca.markets/us/docs/options-trading)).
