# R2 — Frozen SMC Benchmark

## Purpose

Add the current production SMC evaluator as an independently measured research arm without changing production signal behavior.

## Frozen source

- Benchmark ID: `SMC_FROZEN_BENCHMARK`
- Source strategy: `TMS_V1_COMPREHENSIVE_12`
- Source snapshot: `src/index.js` on 2026-12-16, commit `e3bb265ae8dfb0bf8322c50081d9d013955de708064ea6c31eb1d12ad1de5de2`
- Adapter: `src/research/smc-benchmark.js`

The adapter preserves the production sequence and parameters:
1. H4 EMA100 trend and slope.
2. H1 structure from BOS or confirmed HH/HL and LH/LL swings.
3. Newest qualifying H1 liquidity sweep, including the existing policy that an opposing newer sweep blocks an older favourable sweep.
4. M15 displacement using the configured 1.2 average-body multiplier and 0.6 body/range floor.
5. Three-candle FVG confirmation, requiring each adjacent M15 interval to be no greater than 1.5 intervals.
6. A later retest after the completed H1 sweep and FVG confirmation.
7. Existing ATR stop buffer, 5 ATR maximum risk, 1.5R TP1 and 3R TP2 references.

No threshold, lookback, sweep-selection or FVG rule is tuned in this benchmark. A changed rule must be a separately named strategy variant.

## Backtest integration

`compareResearchStrategies` now runs five arms on the same dataset fingerprint and cost assumptions:
- `TREND_CONTINUATION`
- `BREAKOUT_RETEST`
- `MEAN_REVERSION`
- `SMC_FROZEN_BENCHMARK`
- `HYBRID`

All candidates use the common research simulator for next-M15-open entry, explicit costs and stop-first same-bar handling. Therefore, SMC's production reference close is treated as a signal reference; the backtest does not fill at that historical close.

The simulator also normalizes exits to the same configurable `targetR` for all five strategies. It does **not** reproduce the production SMC staged 50% TP1 at 1.5R / remaining 50% TP2 at 3R exit model. The SMC comparison is therefore a frozen-entry/stop benchmark under a common exit policy, not a full reproduction of production trade management.

## Controls and limitations

- The adapter is research-only and is not imported by `src/index.js`.
- Inputs are restricted to fully closed H4/H1/M15 candles at each decision timestamp.
- The newest-sweep policy is intentionally preserved; no alternative is smuggled into the benchmark.
- A synthetic no-lookahead test appends future, not-yet-closed candles and verifies that the benchmark result does not change.
- This is a source-level frozen copy, not yet a differential proof against the private production function over a large golden dataset. That equivalence audit remains a required review item before relying on performance comparisons.
- Broker-specific variable bid/ask spread, commissions, swap schedules, partial exits and tick-level stop fills are still not available.
- No production signals, Telegram delivery, order placement, or deployment are changed or enabled.

## Validation

Run the isolated tests:

```sh
node --experimental-default-type=module --test tests/research-*.test.js
```

A passing synthetic suite validates the harness mechanics, not strategy profitability.


## Separate aligned-sweep research variant

A separately named `SMC_ALIGNED_SWEEP_VARIANT` / `SMC_ALIGNED_SWEEP_V1` is available for controlled comparison. It scans H1 sweeps newest-to-oldest but skips opposing and ambiguous sweeps, accepting the newest qualifying sweep aligned with the already-computed H4 trend. The frozen `SMC_FROZEN_BENCHMARK` remains unchanged and continues to preserve the original newest-qualifying-sweep policy. This is a hypothesis to test, not an assumed improvement. Both variants still use the common research targetR exit model described above.
