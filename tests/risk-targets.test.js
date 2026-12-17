import test from "node:test";
import assert from "node:assert/strict";
import { buildRiskTargets, pipSizeFor } from "../src/risk-targets.js";

const config = {
  minStopPips: 20,
  maxStopPips: 50,
  minTP1Pips: 50,
  tp1RewardRisk: 1.5,
  maxRiskAtr: 5
};

function h1WithPeak() {
  const highs = [1.1020, 1.1030, 1.1040, 1.1080, 1.1040, 1.1030, 1.1020];
  const lows  = [1.1000, 1.0990, 1.0980, 1.0970, 1.0980, 1.0990, 1.1000];
  return highs.map((high, i) => ({
    time: 1_800_000_000_000 + i * 3_600_000,
    open: (high + lows[i]) / 2,
    high,
    low: lows[i],
    close: (high + lows[i]) / 2
  }));
}

function h1WithTrough() {
  const highs = [1.1000, 1.1010, 1.1020, 1.1030, 1.1020, 1.1010, 1.1000];
  const lows  = [1.0980, 1.0970, 1.0960, 1.0900, 1.0960, 1.0970, 1.0980];
  return highs.map((high, i) => ({
    time: 1_800_000_000_000 + i * 3_600_000,
    open: (high + lows[i]) / 2,
    high,
    low: lows[i],
    close: (high + lows[i]) / 2
  }));
}

test("pip conventions are explicit for Gold, JPY and non-JPY FX", () => {
  assert.equal(pipSizeFor("XAUUSD"), 0.10);
  assert.equal(pipSizeFor("USDJPY"), 0.01);
  assert.equal(pipSizeFor("EURUSD"), 0.0001);
});

test("widens a tight BUY structural stop to 20 pips and preserves direction", () => {
  const result = buildRiskTargets("EURUSD", "BUY", 1.1000, 1.0990, 0.001, h1WithPeak(), config);
  assert.equal(result.ok, true);
  assert.equal(result.stop, 1.0980);
  assert.ok(result.stopPips >= 20 && result.stopPips <= 50);
  assert.ok(result.tp1Pips >= 50);
  assert.ok(result.tp1R >= 1.5);
  assert.ok(result.tp2 > result.tp1);
});

test("SELL setup uses downside H1 swing for TP2", () => {
  const result = buildRiskTargets("EURUSD", "SELL", 1.1000, 1.1010, 0.001, h1WithTrough(), config);
  assert.equal(result.ok, true);
  assert.equal(result.stop, 1.1020);
  assert.ok(result.tp2 < result.tp1);
  assert.ok(result.tp1Pips >= 50);
});

test("Gold 0.10 pip convention produces a $2 minimum stop and $5 minimum TP1", () => {
  const highs = [2652, 2653, 2654, 2658, 2654, 2653, 2652];
  const lows  = [2650, 2649, 2648, 2647, 2648, 2649, 2650];
  const bars = highs.map((high, i) => ({
    time: 1_800_000_000_000 + i * 3_600_000,
    open: (high + lows[i]) / 2, high, low: lows[i],
    close: (high + lows[i]) / 2
  }));
  const result = buildRiskTargets("XAUUSD", "BUY", 2650, 2649, 0.5, bars, config);
  assert.equal(result.ok, true);
  assert.equal(result.stop, 2648);
  assert.equal(result.tp1, 2655);
  assert.equal(result.stopPips, 20);
  assert.equal(result.tp1Pips, 50);
});

test("rejects structural stop above the 50-pip maximum", () => {
  const result = buildRiskTargets("EURUSD", "BUY", 1.1000, 1.0940, 0.01, h1WithPeak(), config);
  assert.equal(result.ok, false);
  assert.match(result.reason, /50-pip maximum/);
});

test("rejects a structural stop on the wrong side of entry", () => {
  const result = buildRiskTargets("EURUSD", "BUY", 1.1000, 1.1010, 0.01, h1WithPeak(), config);
  assert.equal(result.ok, false);
  assert.match(result.reason, /wrong side/);
});

test("rejects when the ATR risk ceiling is breached", () => {
  const result = buildRiskTargets("EURUSD", "BUY", 1.1000, 1.0980, 0.0002, h1WithPeak(), config);
  assert.equal(result.ok, false);
  assert.match(result.reason, /volatility risk ceiling/);
});

test("rejects when no confirmed H1 swing exists beyond TP1", () => {
  const flat = Array.from({ length: 8 }, (_, i) => ({
    time: 1_800_000_000_000 + i * 3_600_000,
    open: 1.1000, high: 1.1010, low: 1.0990, close: 1.1000
  }));
  const result = buildRiskTargets("EURUSD", "BUY", 1.1000, 1.0980, 0.001, flat, config);
  assert.equal(result.ok, false);
  assert.match(result.reason, /No confirmed H1 swing/);
});
