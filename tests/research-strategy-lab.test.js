import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyMarketRegime,
  evaluateBreakoutRetest,
  evaluateMeanReversion,
  selectHybridCandidate
} from "../src/research/strategy-lab.js";

const HOUR = 60 * 60 * 1000;
const base = Date.UTC(2026, 0, 5, 0, 0, 0);

function makeSeries(count, duration, closeAt) {
  return Array.from({ length: count }, (_, index) => {
    const close = closeAt(index);
    return {
      time: base + index * duration,
      open: close - 0.02,
      high: close + 0.2,
      low: close - 0.2,
      close
    };
  });
}

function inputFor(h4, h1, m15) {
  return {
    h4,
    h1,
    m15,
    decisionTimeMs: base + 70 * 4 * HOUR
  };
}

test("insufficient completed history is classified as UNCERTAIN", () => {
  const input = inputFor(
    makeSeries(20, 4 * HOUR, i => 100 + i),
    makeSeries(20, HOUR, i => 100 + i),
    makeSeries(20, 15 * 60 * 1000, i => 100 + i)
  );
  assert.equal(classifyMarketRegime(input).regime, "UNCERTAIN");
});

test("aligned directional synthetic data is classified as TREND_UP", () => {
  const input = inputFor(
    makeSeries(60, 4 * HOUR, i => 100 + i * 0.1),
    makeSeries(60, HOUR, i => 100 + i * 0.1),
    makeSeries(60, 15 * 60 * 1000, i => 100 + i * 0.03)
  );
  assert.equal(classifyMarketRegime(input).regime, "TREND_UP");
});

test("flat oscillating synthetic data is classified as RANGE", () => {
  const oscillate = i => 100 + (i % 2 ? 0.05 : -0.05);
  const input = inputFor(
    makeSeries(60, 4 * HOUR, oscillate),
    makeSeries(60, HOUR, oscillate),
    makeSeries(60, 15 * 60 * 1000, oscillate)
  );
  assert.equal(classifyMarketRegime(input).regime, "RANGE");
});

test("breakout specialist requires a breakout followed by a retest", () => {
  const m15 = makeSeries(60, 15 * 60 * 1000, () => 100);
  m15[58] = {
    time: base + 78 * 15 * 60 * 1000,
    open: 100,
    high: 103,
    low: 99.9,
    close: 102
  };
  m15[59] = {
    time: base + 79 * 15 * 60 * 1000,
    open: 101.2,
    high: 102,
    low: 100.1,
    close: 101.5
  };
  const input = inputFor(
    makeSeries(60, 4 * HOUR, i => 100 + i * 0.01),
    makeSeries(60, HOUR, i => 100 + i * 0.01),
    m15
  );
  const result = evaluateBreakoutRetest(input);
  assert.equal(result.status, "CANDIDATE");
  assert.equal(result.side, "BUY");
});

test("regime classifier recognises a completed breakout followed by a retest", () => {
  const m15 = makeSeries(60, 15 * 60 * 1000, () => 100);
  m15[58] = {
    time: base + 58 * 15 * 60 * 1000,
    open: 100,
    high: 103,
    low: 99.9,
    close: 102
  };
  m15[59] = {
    time: base + 59 * 15 * 60 * 1000,
    open: 101.2,
    high: 102,
    low: 100.1,
    close: 101.5
  };
  const input = inputFor(
    makeSeries(60, 4 * HOUR, i => 100 + i * 0.01),
    makeSeries(60, HOUR, i => 100 + i * 0.01),
    m15
  );
  assert.equal(classifyMarketRegime(input).regime, "BREAKOUT_EXPANSION");
});

test("extreme volatility veto takes precedence over a breakout-shaped retest", () => {
  const m15 = makeSeries(80, 15 * 60 * 1000, () => 100);
  for (let i = 66; i <= 77; i++) {
    const close = i % 2 ? 100 : 90;
    m15[i] = {
      time: base + i * 15 * 60 * 1000,
      open: close - 0.02,
      high: close + 0.2,
      low: close - 0.2,
      close
    };
  }
  m15[58] = {
    time: base + 58 * 15 * 60 * 1000,
    open: 100,
    high: 103,
    low: 99.9,
    close: 102
  };
  m15[59] = {
    time: base + 59 * 15 * 60 * 1000,
    open: 101.2,
    high: 102,
    low: 100.1,
    close: 101.5
  };
  const input = inputFor(
    makeSeries(60, 4 * HOUR, i => 100 + i * 0.01),
    makeSeries(60, HOUR, i => 100 + i * 0.01),
    m15
  );
  const result = classifyMarketRegime(input);
  assert.equal(result.regime, "HIGH_VOLATILITY");
  assert.ok(result.metrics.volatilityRatio >= 2.2);
});

test("volatility ratio compares current ATR with a non-overlapping baseline", () => {
  const m15 = makeSeries(80, 15 * 60 * 1000, () => 100);
  for (let i = 66; i < 80; i++) {
    const close = i % 2 ? 100 : 90;
    m15[i] = {
      time: base + i * 15 * 60 * 1000,
      open: close - 0.02,
      high: close + 0.2,
      low: close - 0.2,
      close
    };
  }
  const result = classifyMarketRegime(inputFor(
    makeSeries(60, 4 * HOUR, i => 100 + i * 0.01),
    makeSeries(60, HOUR, i => 100 + i * 0.01),
    m15
  ));
  assert.equal(result.regime, "HIGH_VOLATILITY");
  assert.ok(result.metrics.volatilityRatio >= 2.2);
});

test("hybrid router abstains in UNCERTAIN and HIGH_VOLATILITY regimes", () => {
  const candidate = { strategy: "TREND_CONTINUATION", status: "CANDIDATE", side: "BUY" };
  assert.equal(selectHybridCandidate({ regime: "UNCERTAIN" }, [candidate]).status, "NO_TRADE");
  assert.equal(selectHybridCandidate({ regime: "HIGH_VOLATILITY" }, [candidate]).status, "NO_TRADE");
});

test("hybrid router only selects the specialist mapped to the regime", () => {
  const candidates = [
    { strategy: "TREND_CONTINUATION", status: "CANDIDATE", side: "BUY" },
    { strategy: "MEAN_REVERSION", status: "CANDIDATE", side: "SELL" }
  ];
  const selected = selectHybridCandidate({ regime: "RANGE" }, candidates);
  assert.equal(selected.status, "SELECTED_FOR_RESEARCH");
  assert.equal(selected.strategy, "MEAN_REVERSION");
  assert.equal(selected.side, "SELL");
});

test("mean reversion cannot run outside a RANGE regime", () => {
  const m15 = makeSeries(60, 15 * 60 * 1000, () => 100);
  const result = evaluateMeanReversion(
    inputFor(
      makeSeries(60, 4 * HOUR, i => 100 + i * 0.1),
      makeSeries(60, HOUR, i => 100 + i * 0.1),
      m15
    ),
    { regime: "TREND_UP" }
  );
  assert.equal(result.status, "REJECTED");
});
