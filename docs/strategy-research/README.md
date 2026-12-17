# TMS FX SENTINEL — Hybrid Strategy Research Protocol

**Status:** Research specification / not production trading logic  
**Architecture:** Regime-aware hybrid  
**Primary objective:** Robustness and capital preservation  
**Production baseline:** `TMS_V1_COMPREHENSIVE_12` (preserve unchanged)

## 1. Safety boundary

This work is research-only. It must not:
- alter live BUY/SELL signal generation;
- enable technical alerts or automated orders;
- route research candidates to subscribers as signals;
- describe backtests or broker-reported records as verified executions;
- silently replace the production strategy.

All candidate strategies must be independently versioned and compared on identical, timestamp-aligned data.

## 2. Research architecture

1. **Data gate** — validate timestamps, ordering, duplicate bars, OHLC integrity, candle completion and gaps.
2. **Regime classifier** — classify trend, range, breakout/expansion, high-volatility and uncertain conditions using only information available at the decision time.
3. **Independent specialists** — trend continuation, breakout/retest, range mean reversion and the existing SMC model.
4. **Candidate evaluator** — produce zero or one eligible candidate per specialist, including explicit rejection reasons.
5. **Portfolio/selection layer** — compare standalone specialists with regime-selected hybrid results. Conflicts default to no trade.
6. **Execution simulator** — model spread, commission, slippage, swap where relevant, conservative stop fills and partial exits.
7. **Evaluation layer** — report expectancy, profit factor, drawdown, exposure, trade count, regime and symbol breakdowns, plus uncertainty.

The first implementation milestone is a pure, testable research data layer. It is deliberately not imported by the production Worker entry point.

## 3. Canonical research data contract

Each candle is represented as:

```js
{ time: 1760000000000, open: 1.1, high: 1.2, low: 1.0, close: 1.15 }
```

- `time` is candle open time; numeric seconds, milliseconds or ISO timestamp accepted by the validator.
- Candle close time is `time + timeframeDuration`.
- A decision at time `t` may only consume candles whose close time is at or before `t`.
- Input must be chronological. The validator never silently sorts, repairs or deduplicates.
- Duplicate or out-of-order timestamps reject the series.
- Invalid OHLC bars are excluded and counted.
- Gaps are classified as weekend-crossing or non-weekend; neither is silently filled.
- The source, retrieval time, symbol, timeframe and raw archive reference must be retained by the future dataset manifest.

## 4. Candidate strategies

### A. Trend continuation
H4 directional regime; H1 trend/structure confirmation; M15 pullback and continuation trigger. Use simple, pre-registered definitions before parameter tuning.

### B. Breakout and retest
Define a range using prior completed bars; require a close beyond the boundary; evaluate retest/continuation without using future bars to define the original range.

### C. Range mean reversion
Eligible only when range conditions are independently confirmed. Require a measurable extension and rejection/return trigger. Disable against strong directional regimes.

### D. SMC / liquidity
Preserve the existing H4 trend → H1 structure/sweep → M15 displacement/FVG/retest candidate as a frozen benchmark. Do not change its newest-sweep policy while comparing candidates; test any alternative as a separately named variant.

## 5. Regime classifier rules

The classifier must emit one of:
- `TREND_UP`
- `TREND_DOWN`
- `RANGE`
- `BREAKOUT_EXPANSION`
- `HIGH_VOLATILITY`
- `UNCERTAIN`

The initial classifier should be deterministic and interpretable. Candidate inputs include EMA slope/position, swing structure, directional movement, ATR percentile and range-boundary closes. Thresholds must be selected on training data only and then frozen for each evaluation window.

`UNCERTAIN`, conflicting timeframes, stale quotes, incomplete candles or failed data validation must yield no trade.

## 6. Backtest protocol

- Use the same synchronized data windows for every specialist.
- Keep XAUUSD results separate from FX pairs; do not pool unlike instruments without a justified normalization.
- Evaluate decisions only after all required candles close.
- Define entry at the next realistically executable price, not an impossible same-close fill unless explicitly justified.
- Include spread, commission, slippage and swap where applicable. Show gross and net results separately.
- If intrabar order is unknowable from OHLC, use conservative stop-first scoring or higher-resolution data.
- Do not score trades across unexplained data gaps.
- Record every rejected candidate and its first rejection reason.
- Report unresolved/open-at-window-end trades separately; do not silently discard them.

## 7. Validation and overfitting controls

1. Chronological training, validation and untouched test partitions.
2. Walk-forward evaluation across multiple rolling windows.
3. Parameter sensitivity: nearby values must not collapse performance.
4. Regime, symbol, session and volatility breakdowns.
5. Track the number of strategy variants and parameter combinations tested.
6. Use bootstrap/confidence intervals where appropriate; report sample sizes.
7. Compare the hybrid against each standalone specialist and a no-trade baseline.
8. No threshold tuning on the final untouched test set.

## 8. Provisional promotion gates

These are research gates to review before implementation, not evidence of current performance:
- at least 100 closed trades per specialist before considering a promotion decision;
- positive out-of-sample expectancy after estimated costs;
- out-of-sample profit factor above 1.20 as a screening threshold, not a guarantee;
- drawdown within a separately approved risk budget;
- performance not concentrated in one symbol, one short interval or one narrow parameter choice;
- positive or defensible results across multiple walk-forward windows;
- all data-quality and look-ahead tests pass.

If a candidate fails, retain it as a research result; do not relax gates simply to obtain a signal-producing strategy.

## 9. Delivery sequence

- **R0:** Data-quality and no-lookahead utilities (isolated; unit tested).
- **R1:** Reproducible dataset manifests and benchmark backtest harness.
- **R2:** Frozen SMC benchmark adapter and apples-to-apples five-arm comparison.
- **R3:** Regime classifier and hybrid selector audit, including regime-conditioned specialist results.
- **R4:** Walk-forward evaluation, uncertainty and parameter-sensitivity report.
- **R5:** Archive export/runner integration with reproducible source manifests and broker-calibrated costs.
- **R6:** Shadow/demo observation only after research acceptance.

No research milestone authorizes a production deployment. Production integration requires separate review and explicit approval.


The backtest comparison includes both the frozen production SMC benchmark and the separate `SMC_ALIGNED_SWEEP_VARIANT`. The latter tests whether selecting the newest trend-aligned sweep changes candidate frequency and out-of-sample performance; it is not promoted to production without evidence.
