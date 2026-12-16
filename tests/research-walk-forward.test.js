import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWalkForwardFolds,
  buildParameterGrid,
  blockBootstrapConfidenceInterval
} from "../src/research/walk-forward.js";

const M15 = 15 * 60 * 1000;
const H1 = 60 * 60 * 1000;
const H4 = 4 * H1;
const start = Date.UTC(2025, 0, 1);

function bars(count, duration) {
  return Array.from({ length: count }, (_, i) => {
    const close = 100 + Math.sin(i / 7) * 0.4 + i * 0.001;
    return { time: start + i * duration, open: close, high: close + 0.2, low: close - 0.2, close };
  });
}

function dataset() {
  return {
    usable: true,
    symbol: "EURUSD",
    fingerprint: "sha256:test-fixture",
    coverage: { overlapStartMs: start, overlapEndMs: start + 400 * H1 },
    candles: { h4: bars(100, H4), h1: bars(400, H1), m15: bars(1600, M15) }
  };
}

test("walk-forward folds are chronological, disjoint and separated by embargo", () => {
  const folds = buildWalkForwardFolds(dataset(), {
    foldCount: 2,
    initialTrainFraction: 0.40,
    validationFraction: 0.15,
    testFraction: 0.15,
    stepFraction: 0.15,
    embargoMs: H1,
    warmupBars: { h4: 20, h1: 20, m15: 65 }
  });
  assert.equal(folds.length, 2);
  for (const fold of folds) {
    assert.ok(fold.train.startMs < fold.train.endMs);
    assert.ok(fold.train.endMs < fold.validation.startMs);
    assert.ok(fold.validation.endMs < fold.test.startMs);
    assert.equal(fold.validation.startMs - fold.train.endMs, H1);
    assert.equal(fold.test.startMs - fold.validation.endMs, H1);
  }
  assert.ok(folds[1].train.endMs > folds[0].train.endMs);
});

test("walk-forward rejects a fold whose partitions exceed available chronology", () => {
  assert.throws(() => buildWalkForwardFolds(dataset(), {
    foldCount: 3,
    initialTrainFraction: 0.6,
    validationFraction: 0.2,
    testFraction: 0.2,
    stepFraction: 0.2,
    warmupBars: { h4: 20, h1: 20, m15: 65 }
  }), /do not fit|empty or out-of-range/);
});

test("warm-up is enforced instead of pretending short history is sufficient", () => {
  assert.throws(() => buildWalkForwardFolds(dataset(), {
    foldCount: 1,
    initialTrainFraction: 0.4,
    validationFraction: 0.15,
    testFraction: 0.15,
    stepFraction: 0.1
  }), /lacks required pre-evaluation warm-up/);
});

test("parameter grid is deterministic and one-factor-at-a-time", () => {
  const grid = buildParameterGrid({
    targetR: [1.5, 2, 2.5],
    volatilityThreshold: [2, 2.2, 2.4],
    meanReversionExtensionAtr: [1.25, 1.5, 1.75]
  });
  assert.equal(grid.length, 7);
  assert.deepEqual(grid, buildParameterGrid({
    targetR: [1.5, 2, 2.5],
    volatilityThreshold: [2, 2.2, 2.4],
    meanReversionExtensionAtr: [1.25, 1.5, 1.75]
  }));
  assert.equal(grid[0].targetR, 2);
});

test("parameter grid rejects duplicate and non-finite values", () => {
  assert.throws(() => buildParameterGrid({ targetR: [1, 1] }), /unique finite/);
  assert.throws(() => buildParameterGrid({ targetR: [NaN] }), /unique finite/);
});

test("block bootstrap is reproducible and returns ordered confidence bounds", () => {
  const values = Array.from({ length: 40 }, (_, i) => (i % 5) - 1.5);
  const options = { repetitions: 500, blockLength: 4, seed: 42 };
  const first = blockBootstrapConfidenceInterval(values, options);
  const second = blockBootstrapConfidenceInterval(values, options);
  assert.deepEqual(first, second);
  assert.equal(first.status, "ESTIMATED");
  assert.ok(first.lower <= first.median);
  assert.ok(first.median <= first.upper);
});

test("block bootstrap refuses to manufacture an interval from a small sample", () => {
  const result = blockBootstrapConfidenceInterval([1, -1, 0.5], { minimumSamples: 20 });
  assert.equal(result.status, "INSUFFICIENT_SAMPLE");
  assert.equal(result.lower, null);
  assert.equal(result.upper, null);
});
