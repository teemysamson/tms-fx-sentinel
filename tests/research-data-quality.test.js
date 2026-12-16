import test from "node:test";
import assert from "node:assert/strict";
import {
  validateCandleSeries,
  closedCandlesAt
} from "../src/research/data-quality.js";

const HOUR = 60 * 60 * 1000;
const base = Date.UTC(2026, 0, 5, 0, 0, 0);

function candle(time, values = {}) {
  return {
    time,
    open: 100,
    high: 102,
    low: 98,
    close: 101,
    ...values
  };
}

test("accepts chronological completed candles", () => {
  const result = validateCandleSeries([
    candle(base),
    candle(base + HOUR)
  ], "1h", base + 2 * HOUR);

  assert.equal(result.status, "PASS");
  assert.equal(result.candles.length, 2);
  assert.equal(result.diagnostics.gaps, 0);
});

test("excludes a still-forming candle", () => {
  const result = validateCandleSeries([
    candle(base),
    candle(base + HOUR)
  ], "1h", base + HOUR + 30 * 60 * 1000);

  assert.equal(result.candles.length, 1);
  assert.equal(result.diagnostics.incompleteCandles, 1);
  assert.equal(result.status, "WARN");
});

test("rejects duplicate timestamps instead of silently deduplicating", () => {
  const result = validateCandleSeries([
    candle(base),
    candle(base)
  ], "1h", base + 3 * HOUR);

  assert.equal(result.status, "REJECT");
  assert.equal(result.usable, false);
  assert.equal(result.diagnostics.duplicateTimestamps, 1);
  assert.equal(result.candles.length, 0);
});

test("rejects out-of-order timestamps instead of sorting them", () => {
  const result = validateCandleSeries([
    candle(base + HOUR),
    candle(base)
  ], "1h", base + 3 * HOUR);

  assert.equal(result.status, "REJECT");
  assert.equal(result.diagnostics.outOfOrderTimestamps, 1);
});

test("flags malformed OHLC data", () => {
  const result = validateCandleSeries([
    candle(base, { high: 99 })
  ], "1h", base + 2 * HOUR);

  assert.equal(result.status, "REJECT");
  assert.equal(result.usable, false);
  assert.equal(result.diagnostics.invalidOHLC, 1);
  assert.equal(result.candles.length, 0);
});

test("closedCandlesAt never includes a candle before its close time", () => {
  const bars = [
    candle(base),
    candle(base + HOUR),
    candle(base + 2 * HOUR)
  ];

  const result = closedCandlesAt(bars, "1h", base + 2 * HOUR);
  assert.deepEqual(result.map(item => item.time), [base, base + HOUR]);
});

test("classifies gaps without treating weekend gaps as ordinary missing bars", () => {
  const friday = Date.UTC(2026, 0, 9, 20, 0, 0);
  const monday = Date.UTC(2026, 0, 12, 0, 0, 0);
  const result = validateCandleSeries([
    candle(friday),
    candle(monday)
  ], "1h", monday + 2 * HOUR);

  assert.equal(result.diagnostics.gaps, 1);
  assert.equal(result.diagnostics.weekendGaps, 1);
  assert.equal(result.diagnostics.nonWeekendGaps, 0);
});
