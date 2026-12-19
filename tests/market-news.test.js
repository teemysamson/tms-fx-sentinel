import test from "node:test";
import assert from "node:assert/strict";
import { classifyMarketNews, filterMarketNews, newsInstrumentLabel, NEWS_INSTRUMENTS } from "../src/market-news.js";

test("Bitcoin headlines are tagged only for BTCUSD", () => {
  assert.deepEqual(
    classifyMarketNews({ title: "Spot Bitcoin ETF sees fresh inflows" }),
    ["BTCUSD"]
  );
});

test("US macro headlines are relevant to USD-linked markets including Gold and BTC", () => {
  const result = classifyMarketNews({ title: "Federal Reserve holds rates as US inflation cools" });
  assert.ok(result.includes("XAUUSD"));
  assert.ok(result.includes("EURUSD"));
  assert.ok(result.includes("BTCUSD"));
  assert.equal(result.length, 9);
});

test("standalone Fed headlines are recognized as USD macro news", () => {\n  assert.equal(classifyMarketNews({ title: "Fed officials signal patience on rates" }).length, 9);\n});\n\ntest("currency-specific headlines map to the corresponding pair", () => {
  assert.deepEqual(
    classifyMarketNews({ title: "Bank of England signals a cautious outlook" }),
    ["GBPUSD"]
  );
  assert.deepEqual(
    classifyMarketNews({ title: "Bank of Japan discusses policy settings" }),
    ["USDJPY"]
  );
});

test("oil headlines map to USDCAD and not to unrelated markets", () => {
  assert.deepEqual(
    classifyMarketNews({ title: "Brent crude prices rise on supply concerns" }),
    ["USDCAD"]
  );
});

test("unmatched headlines are excluded from filtered market news", () => {
  const items = [
    { title: "Bitcoin exchange announces new custody service" },
    { title: "Local football club wins final" }
  ];
  assert.equal(filterMarketNews(items, "BTCUSD").length, 1);
  assert.equal(filterMarketNews(items, "ALL").length, 1);
});

test("BTC alias and instrument labels are supported", () => {
  assert.equal(filterMarketNews([{ title: "Bitcoin rally continues" }], "BTC").length, 1);
  assert.equal(newsInstrumentLabel("BTCUSD"), "Bitcoin (BTCUSD)");
  assert.equal(NEWS_INSTRUMENTS.length, 9);
});
