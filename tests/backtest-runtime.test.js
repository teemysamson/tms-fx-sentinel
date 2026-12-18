import test from "node:test";
import assert from "node:assert/strict";
import { minimumKvExpirationTtl, rotatingSymbols } from "../src/backtest-runtime.js";

test("short KV locks still use Cloudflare's 60-second minimum expiry", () => {
  assert.equal(minimumKvExpirationTtl(5), 60);
  assert.equal(minimumKvExpirationTtl(30), 60);
});

test("longer KV locks retain requested duration plus safety margin", () => {
  assert.equal(minimumKvExpirationTtl(240), 270);
});

test("invalid KV lock durations are rejected", () => {
  assert.throws(() => minimumKvExpirationTtl(0), /positive number/);
  assert.throws(() => minimumKvExpirationTtl(Number.NaN), /positive number/);
});

test("scheduled symbol batches rotate without losing or duplicating symbols", () => {
  const symbols = ["XAUUSD", "EURUSD", "GBPUSD", "USDJPY", "USDCHF", "USDCAD", "AUDUSD", "NZDUSD"];
  assert.deepEqual(rotatingSymbols(symbols, 0, 4), ["XAUUSD", "EURUSD", "GBPUSD", "USDJPY"]);
  assert.deepEqual(rotatingSymbols(symbols, 4, 4), ["USDCHF", "USDCAD", "AUDUSD", "NZDUSD"]);
  assert.deepEqual(rotatingSymbols(symbols, 6, 4), ["AUDUSD", "NZDUSD", "XAUUSD", "EURUSD"]);
});

