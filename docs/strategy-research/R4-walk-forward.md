# R4 — Chronological walk-forward evaluation

## Purpose

R4 adds an isolated research evaluator. It does not connect to Telegram delivery,
Cloudflare KV, broker execution, or the production Worker.

## Method

- Anchored expanding windows in strict chronological order; no random shuffle.
- Each fold has train, validation and later test partitions.
- An explicit time embargo separates train/validation and validation/test.
- The complete earlier candle history remains available for indicator warm-up,
  while entry decisions and simulated exits are constrained to their own window.
- The evaluator refuses folds without the required pre-evaluation H4/H1/M15
  warm-up history.
- The default bounded parameter grid is one-factor-at-a-time, not a Cartesian
  product. It tests target R, the volatility veto threshold, range/trend
  efficiency thresholds, and mean-reversion ATR extension.
- A parameter set is selected using validation expectancy only, subject to a
  minimum closed-trade count. The selected set is then evaluated once on the
  subsequent test window. If no validation set meets the minimum, the test
  window is not evaluated and the fold is marked as unavailable.
- Execution-cost assumptions are passed identically to every strategy.
- Test results include fold profitability, expectancy dispersion, parameter
  selection stability, regime breakdowns and unresolved trade counts.
- A circular moving-block bootstrap estimates uncertainty from chronological
  test-trade returns. It returns no interval below the configured minimum
  sample size.

## Default research grid

| Parameter | Values |
|---|---|
| targetR | 1.5, 2.0, 2.5 |
| volatilityThreshold | 2.0, 2.2, 2.4 |
| rangeEfficiencyMax | 0.18, 0.22, 0.26 |
| trendEfficiencyMin | 0.28, 0.30, 0.34 |
| meanReversionExtensionAtr | 1.25, 1.50, 1.75 |

The baseline is the middle value for each parameter. One-factor-at-a-time
variants isolate local sensitivity and limit the number of comparisons.
These are predeclared research values, not empirically optimal settings.

## Important limitations

1. The current dataset overlap can be much shorter than the individual H4
   archive. A large H4 history does not compensate for a short common H4/H1/M15
   overlap. The evaluator correctly refuses folds without sufficient warm-up.
2. OHLC bars cannot reveal the true intrabar path. The shared simulator keeps
   its conservative stop-first rule for same-bar stop/target ambiguity.
3. Spread, slippage, commission and swap remain assumptions until calibrated
   against broker-specific historical data.
4. Bootstrap intervals depend on the selected block length and observed
   sequence; they do not remove regime, sampling or execution uncertainty.
5. The frozen SMC arm still uses the common research target-R exit model, not
   production's staged TP1/TP2 management.
6. The SMC copy still requires differential equivalence testing against the
   production evaluator before its results can be treated as a faithful replica.
7. This methodology does not establish profitability or authorize live signals.

## Validation

Run:

```sh
node --experimental-default-type=module --test tests/research-*.test.js
```

R4 tests cover fold chronology, embargo boundaries, warm-up refusal,
deterministic one-factor parameter grids, bootstrap reproducibility and
small-sample handling.
