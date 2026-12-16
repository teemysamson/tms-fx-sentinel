# R3 — Regime Classifier and Hybrid Router Audit

## Changes

### Volatility calculation
The previous volatility ratio used an overlapping reference window. The latest 14 true ranges were partly included in the 50-bar reference median, which diluted the measured shock. The audited calculation now compares:
- current ATR proxy: mean of the latest 14 true ranges;
- baseline: median of the preceding 50 true ranges, excluding the current 14-bar window.

A full 65-candle M15 history is required before this ratio is available. If it is unavailable, the classifier does not invent a volatility reading.

### Hard high-volatility veto
The classifier now checks the high-volatility condition before the breakout/retest pattern. A breakout-shaped setup cannot bypass the high-volatility abstention rule. At the provisional ratio threshold of 2.2, the regime is `HIGH_VOLATILITY` and the hybrid router returns no trade.

This is a conservative control, not a claim that 2.2 is an optimal threshold. It must be reviewed on training data and frozen before validation/test.

### Regime-conditioned metrics
Completed research backtests now include `metrics.byRegime` with candidate count, closed count, wins/losses, win rate, net profit factor, net R, net expectancy, drawdown, unresolved and rejected counts.

Unresolved and rejected candidates remain separate from closed-trade performance. The regime summary is descriptive; it does not imply statistical significance.

## Hybrid routing contract

- `TREND_UP` and `TREND_DOWN` route only to trend continuation.
- `BREAKOUT_EXPANSION` routes only to breakout/retest.
- `RANGE` routes only to mean reversion.
- `HIGH_VOLATILITY` and `UNCERTAIN` abstain.
- SMC remains a separately benchmarked specialist and is not automatically routed until comparative evidence supports a rule.
- If the mapped specialist does not produce a valid candidate, the hybrid does not substitute another strategy.

## Remaining limitations

- EMA/efficiency/volatility thresholds remain provisional defaults; no calibration on the untouched test partition is allowed.
- The regime classifier is a simple deterministic research heuristic, not a predictive model.
- The existing breakout detector is a short-horizon pattern check and needs broader sensitivity testing.
- Regime metrics alone do not provide walk-forward stability, confidence intervals, or reliable risk-of-ruin estimates.
- Production strategy and live Worker behavior remain unchanged.

## Validation targets

Synthetic tests cover:
- high volatility overriding a breakout-shaped pattern;
- non-overlapping volatility baseline;
- hybrid abstention in uncertain/high-volatility regimes;
- regime metric accounting for closed, unresolved and rejected outcomes.

A passing test suite validates code paths, not the profitability of the regime thresholds.
