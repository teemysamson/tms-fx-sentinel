# R1 — Reproducible Dataset and Benchmark Backtest Harness

This module is research-only and is not imported by the production Worker entry point.

## Dataset contract

Use `createDatasetManifest({ symbol, source, retrievedAt, asOfMs, candles })` where candles contains chronological canonical H4, H1 and M15 arrays. Candle time is open time. The manifest:
- validates each timeframe using the R0 validator;
- excludes incomplete candles;
- rejects duplicate/out-of-order timestamps and empty or non-overlapping timeframe coverage;
- records per-timeframe diagnostics and common coverage;
- creates a SHA-256 fingerprint over canonical OHLC content and source metadata.

The fingerprint identifies the exact candle content used for a run. It is not a claim that the upstream provider's data is authoritative.

## Chronological splits

`splitDatasetChronologically(dataset)` creates 60/20/20 train, validation and test windows by M15 close time. Earlier bars remain available as warm-up history, but each window's M15 evaluation bars are disjoint and strictly chronological. Ratios can be supplied but must be positive and sum to 1.

## Backtest harness

`runResearchBacktest({ dataset, strategy, costs, targetR })` supports:
- `TREND_CONTINUATION`
- `BREAKOUT_RETEST`
- `MEAN_REVERSION`
- `HYBRID`

At each decision, all higher- and lower-timeframe inputs are restricted to fully closed candles. A candidate is entered at the next M15 open, not at the signal candle close. The simulator applies adverse half-spread and slippage to both entry and exit, commission in R, and a user-supplied swap cost per held M15 candle. OHLC same-candle ambiguity is resolved stop-first. Trades crossing a missing M15 interval or reaching the end of the data remain unresolved and are not counted as wins/losses.

Execution costs must be supplied in instrument price units / R units. Zero costs are allowed for a gross baseline, but a zero-cost result must never be presented as net performance. Broker-specific contract sizing, quote bid/ask history, variable spread, financing schedules and partial exits are not yet modelled.

`compareResearchStrategies` runs the three standalone specialists and the hybrid selector against the same dataset fingerprint and execution-cost assumptions.

## Important limitation

The SMC production evaluator is not imported into this research harness. It remains a frozen benchmark requiring a safe adapter to its private strategy functions and exact historical inputs. Until that adapter exists, comparison reports must not imply that SMC was included.

## Commands

Run tests:

```sh
node --experimental-default-type=module --test tests/research-*.test.js
```

The harness is currently a pure Node-compatible module. It does not read Cloudflare KV, fetch provider data, send Telegram messages, or modify production routes. A later controlled data-export/runner integration must preserve the same manifest fingerprint and access controls.
