import test from "node:test";
import assert from "node:assert/strict";
import { createDatasetManifest, splitDatasetChronologically } from "../src/research/dataset-manifest.js";
import { runResearchBacktest, compareResearchStrategies } from "../src/research/backtest.js";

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

test("dataset manifest fingerprints identical canonical candle content deterministically", async () => {
  const input = datasetInput();
  const first = await createDatasetManifest(input);
  const second = await createDatasetManifest(input);
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(first.status, "PASS");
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
  assert.equal(result.results.length, 4);
  assert.ok(result.results.every(item => item.fingerprint === dataset.fingerprint));
  assert.deepEqual(result.comparison.map(item => item.strategy), [
    "TREND_CONTINUATION", "BREAKOUT_RETEST", "MEAN_REVERSION", "HYBRID"
  ]);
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
