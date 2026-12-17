import test from "node:test";
import assert from "node:assert/strict";
import { createDatasetManifest, splitDatasetChronologically } from "../src/research/dataset-manifest.js";
import { runResearchBacktest, compareResearchStrategies, summarizeRegimeBreakdown } from "../src/research/backtest.js";
import { evaluateFrozenSMC, evaluateAlignedSweepSMC, detectLiquiditySweep, FROZEN_SMC_VERSION, ALIGNED_SMC_VERSION } from "../src/research/smc-benchmark.js";

const M15 = 15 * 60 * 1000;
const H1 = 60 * 60 * 1000;
const H4 = 4 * H1;
const start = Date.UTC(2026, 0, 5, 0, 0, 0);

function makeBars(count, duration, fn = () => 100) {
  return Array.from({ length: count }, (_, index) => {
    const close = fn(index);
    return {
      time: start + index * duration,
      open: close,
      high: close + 0.2,
      low: close - 0.2,
      close
    };
  });
}

function datasetInput({ h4, h1, m15 } = {}) {
  return {
    symbol: "EURUSD",
    source: "SYNTHETIC_TEST",
    asOfMs: start + 500 * H4,
    candles: {
      h4: h4 || makeBars(100, H4, i => 1.1 + i * 0.0001),
      h1: h1 || makeBars(200, H1, i => 1.1 + i * 0.0001),
      m15: m15 || makeBars(500, M15, i => 1.1 + i * 0.00002)
    }
  };
}

test("aligned-sweep policy skips a newer opposing sweep but frozen policy preserves it", () => {
  const bars = Array.from({ length: 30 }, (_, index) => ({
    time: start + index * H1,
    open: 100,
    high: 100.2,
    low: 99.8,
    close: 100
  }));
  bars[5] = { ...bars[5], low: 98 };
  bars[10] = { ...bars[10], high: 102 };
  bars[22] = { ...bars[22], open: 98, low: 97.8, close: 99 };
  bars[27] = { ...bars[27], open: 102, high: 102.2, close: 101 };
  const frozen = detectLiquiditySweep(bars);
  const aligned = detectLiquiditySweep(bars, "BULLISH");
  assert.equal(frozen.direction, "BEARISH");
  assert.equal(frozen.index, 27);
  assert.equal(aligned.direction, "BULLISH");
  assert.equal(aligned.index, 22);
});

test("frozen SMC benchmark rejects insufficient fully closed history", () => {
  const result = evaluateFrozenSMC({
    decisionTimeMs: start + 500 * H4,
    h4: makeBars(109, H4),
    h1: makeBars(100, H1),
    m15: makeBars(200, M15)
  });
  assert.equal(result.status, "REJECTED");
  assert.equal(result.stage, "HISTORY");
  assert.equal(result.benchmarkVersion, FROZEN_SMC_VERSION);
  const alternative = evaluateAlignedSweepSMC({
    decisionTimeMs: start + 500 * H4,
    h4: makeBars(109, H4), h1: makeBars(100, H1), m15: makeBars(200, M15)
  });
  assert.equal(alternative.status, "REJECTED");
  assert.equal(alternative.benchmarkVersion, ALIGNED_SMC_VERSION);
});

test("frozen SMC benchmark ignores candles that have not closed at decision time", () => {
  const decisionTimeMs = start + 120 * H4;
  const input = {
    decisionTimeMs,
    h4: makeBars(120, H4, i => 1.1 + i * 0.0001),
    h1: makeBars(500, H1, i => 1.1 + i * 0.00002),
    m15: makeBars(2000, M15, i => 1.1 + i * 0.000005)
  };
  const baseline = evaluateFrozenSMC(input);
  const alignedBaseline = evaluateAlignedSweepSMC(input);
  const withFuture = evaluateFrozenSMC({
    ...input,
    h4: [...input.h4, { time: decisionTimeMs, open: 1.2, high: 1.21, low: 1.19, close: 1.205 }],
    h1: [...input.h1, { time: decisionTimeMs, open: 1.2, high: 1.21, low: 1.19, close: 1.205 }],
    m15: [...input.m15, { time: decisionTimeMs, open: 1.2, high: 1.21, low: 1.19, close: 1.205 }]
  });
  assert.deepEqual(withFuture, baseline);
  const alignedWithFuture = evaluateAlignedSweepSMC({
    ...input,
    h4: [...input.h4, { time: decisionTimeMs, open: 1.2, high: 1.21, low: 1.19, close: 1.205 }],
    h1: [...input.h1, { time: decisionTimeMs, open: 1.2, high: 1.21, low: 1.19, close: 1.205 }],
    m15: [...input.m15, { time: decisionTimeMs, open: 1.2, high: 1.21, low: 1.19, close: 1.205 }]
  });
  assert.deepEqual(alignedWithFuture, alignedBaseline);
});

test("regime breakdown reports closed performance and unresolved/rejected counts separately", () => {
  const result = summarizeRegimeBreakdown([
    { regime: "TREND_UP", status: "CLOSED", netR: 2, grossR: 2.1 },
    { regime: "TREND_UP", status: "CLOSED", netR: -1, grossR: -0.9 },
    { regime: "TREND_UP", status: "UNRESOLVED_END" },
    { regime: "RANGE", status: "REJECTED" }
  ]);
  assert.equal(result.TREND_UP.candidates, 3);
  assert.equal(result.TREND_UP.closedTrades, 2);
  assert.equal(result.TREND_UP.wins, 1);
  assert.equal(result.TREND_UP.losses, 1);
  assert.equal(result.TREND_UP.netR, 1);
  assert.equal(result.TREND_UP.unresolved, 1);
  assert.equal(result.RANGE.rejected, 1);
  assert.equal(result.RANGE.closedTrades, 0);
});

test("dataset manifest fingerprints identical canonical candle content deterministically", async () => {
  const input = datasetInput();
  const first = await createDatasetManifest(input);
  const second = await createDatasetManifest(input);
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(first.status, "PASS", JSON.stringify({ coverage: first.coverage, diagnostics: first.diagnostics, usable: first.usable }));
  assert.equal(first.symbol, "EURUSD");
});

test("dataset manifest changes fingerprint when candle content changes", async () => {
  const first = await createDatasetManifest(datasetInput());
  const changed = datasetInput();
  changed.candles.m15[20].close += 0.0001;
  changed.candles.m15[20].high += 0.0001;
  const second = await createDatasetManifest(changed);
  assert.notEqual(first.fingerprint, second.fingerprint);
});

test("dataset manifest rejects a missing timeframe", async () => {
  const input = datasetInput();
  input.candles.h1 = [];
  const result = await createDatasetManifest(input);
  assert.equal(result.status, "REJECT");
  assert.equal(result.usable, false);
});

test("chronological splits are ordered and have disjoint M15 evaluation bars", async () => {
  const dataset = await createDatasetManifest(datasetInput());
  const splits = splitDatasetChronologically(dataset);
  assert.ok(splits.train.endMs <= splits.validation.startMs);
  assert.ok(splits.validation.endMs <= splits.test.startMs);
  assert.ok(splits.train.evaluationM15.length > 0);
  assert.ok(splits.validation.evaluationM15.length > 0);
  assert.ok(splits.test.evaluationM15.length > 0);
  const trainLast = splits.train.evaluationM15.at(-1).time;
  const validationFirst = splits.validation.evaluationM15[0].time;
  assert.ok(trainLast < validationFirst);
});

test("chronological split rejects ratios that do not sum to one", async () => {
  const dataset = await createDatasetManifest(datasetInput());
  assert.throws(() => splitDatasetChronologically(dataset, {
    train: 0.5, validation: 0.2, test: 0.2
  }), /sum to 1/);
});

test("backtest requires a usable reproducible dataset", async () => {
  const dataset = await createDatasetManifest(datasetInput());
  const invalid = { ...dataset, usable: false };
  assert.throws(() => runResearchBacktest({
    dataset: invalid, strategy: "HYBRID"
  }), /usable dataset/);
});

test("backtest rejects invalid execution cost assumptions", async () => {
  const dataset = await createDatasetManifest(datasetInput());
  assert.throws(() => runResearchBacktest({
    dataset, strategy: "HYBRID", costs: { spreadPrice: -1 }
  }), /non-negative/);
});

test("backtest rejects unsupported strategies", async () => {
  const dataset = await createDatasetManifest(datasetInput());
  assert.throws(() => runResearchBacktest({
    dataset, strategy: "MAGIC"
  }), /Unsupported strategy/);
});

test("backtest result is tied to the dataset fingerprint and reports costs", async () => {
  const dataset = await createDatasetManifest(datasetInput());
  const result = runResearchBacktest({
    dataset,
    strategy: "HYBRID",
    costs: {
      spreadPrice: 0.0001,
      slippagePrice: 0.00002,
      commissionR: 0.02,
      swapCostRPerM15Bar: 0.0001
    }
  });
  assert.equal(result.fingerprint, dataset.fingerprint);
  assert.equal(result.status, "COMPLETED");
  assert.equal(result.assumptions.sameBarAmbiguity, "Stop-first.");
  assert.ok(Number.isFinite(result.metrics.netR));
});

test("comparison runs all specialists and hybrid against the same dataset fingerprint", async () => {
  const dataset = await createDatasetManifest(datasetInput());
  const result = compareResearchStrategies({ dataset });
  assert.equal(result.results.length, 6);
  assert.ok(result.results.every(item => item.fingerprint === dataset.fingerprint));
  assert.deepEqual(result.comparison.map(item => item.strategy), [
    "TREND_CONTINUATION", "BREAKOUT_RETEST", "MEAN_REVERSION", "SMC_FROZEN_BENCHMARK", "SMC_ALIGNED_SWEEP_EXPERIMENT", "HYBRID"
  ]);
});

function breakoutDataset(stopFirst = false) {
  const m15 = makeBars(500, M15, () => 100);
  m15[100] = {
    time: start + 100 * M15,
    open: 100,
    high: 101.2,
    low: 99.9,
    close: 101
  };
  m15[101] = {
    time: start + 101 * M15,
    open: 100.8,
    high: 101.3,
    low: 100.1,
    close: 101.1
  };
  m15[102] = {
    time: start + 102 * M15,
    open: 101.1,
    high: 101.5,
    low: 100.9,
    close: 101.3
  };
  m15[103] = {
    time: start + 103 * M15,
    open: 101.3,
    high: stopFirst ? 104 : 104,
    low: stopFirst ? 99.7 : 101.2,
    close: 103.8
  };
  return createDatasetManifest(datasetInput({ m15 }));
}

test("backtest enters at next M15 open and subtracts explicit execution costs", async () => {
  const dataset = await breakoutDataset(false);
  const result = runResearchBacktest({
    dataset,
    strategy: "BREAKOUT_RETEST",
    costs: {
      spreadPrice: 0.02,
      slippagePrice: 0.01,
      commissionR: 0.02,
      swapCostRPerM15Bar: 0.001
    },
    evaluationStartMs: start + 90 * M15,
    evaluationEndMs: start + 150 * M15
  });
  const trade = result.trades.find(item => item.status === "CLOSED");
  assert.ok(trade, JSON.stringify(result.trades));
  assert.equal(trade.outcome, "TARGET");
  assert.equal(trade.entryTime, start + 102 * M15);
  assert.ok(trade.totalCostR > 0);
  assert.ok(trade.netR < trade.grossR);
});

test("backtest does not use candles beyond the evaluation window to close a trade", async () => {
  const dataset = await breakoutDataset(false);
  const result = runResearchBacktest({
    dataset,
    strategy: "BREAKOUT_RETEST",
    evaluationStartMs: start + 90 * M15,
    // Entry candle closes here; the following target candle is outside the window.
    evaluationEndMs: start + 103 * M15
  });
  const trade = result.trades.find(item => item.status.startsWith("UNRESOLVED"));
  assert.ok(trade, JSON.stringify(result.trades));
  assert.equal(trade.status, "UNRESOLVED_END");
});

test("backtest resolves same-candle stop and target ambiguity stop-first", async () => {
  const dataset = await breakoutDataset(true);
  const result = runResearchBacktest({
    dataset,
    strategy: "BREAKOUT_RETEST",
    evaluationStartMs: start + 90 * M15,
    evaluationEndMs: start + 150 * M15
  });
  const trade = result.trades.find(item => item.status === "CLOSED");
  assert.ok(trade, JSON.stringify(result.trades));
  assert.equal(trade.outcome, "STOP");
  assert.ok(trade.grossR < 0);
});

test("simulator reports insufficient history rather than fabricating results", async () => {
  const dataset = await createDatasetManifest({
    ...datasetInput(),
    candles: {
      h4: makeBars(20, H4),
      h1: makeBars(20, H1),
      m15: makeBars(20, M15)
    }
  });
  const result = runResearchBacktest({ dataset, strategy: "HYBRID" });
  assert.equal(result.status, "INSUFFICIENT_HISTORY");
  assert.equal(result.metrics.closedTrades, 0);
});
