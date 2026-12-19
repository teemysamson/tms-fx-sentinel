// Conservative headline relevance for the monitored markets.
// This module classifies relevance only; it never generates a trading direction.
const RULES = [
  ["XAUUSD", /\\b(gold|bullion|precious metals?|xau|central bank gold|gold reserves?)\\b/i],
  ["EURUSD", /\\b(euro|eur|eurozone|european central bank|ecb)\\b/i],
  ["GBPUSD", /\\b(pound sterling|british pound|sterling|gbp|bank of england|boe|uk economy|uk inflation|uk jobs?)\\b/i],
  ["USDJPY", /\\b(yen|jpy|bank of japan|boj|japan(?:ese)? (?:cpi|inflation|wages?|economy)|japan intervention)\\b/i],
  ["USDCHF", /\\b(swiss franc|chf|swiss national bank|snb|switzerland(?:'s)? (?:cpi|inflation|economy))\\b/i],
  ["USDCAD", /\\b(canadian dollar|loonie|cad|bank of canada|boc|canada(?:'s)? (?:cpi|inflation|jobs?|economy)|crude oil|wti|brent)\\b/i],
  ["AUDUSD", /\\b(australian dollar|aussie|aud|reserve bank of australia|rba|australia(?:'s)? (?:cpi|inflation|jobs?|economy)|china(?:'s)? (?:growth|economy|manufacturing|pmi))\\b/i],
  ["NZDUSD", /\\b(new zealand dollar|kiwi|nzd|reserve bank of new zealand|rbnz|new zealand(?:'s)? (?:cpi|inflation|jobs?|economy)|dairy prices?)\\b/i],
  ["BTCUSD", /\\b(bitcoin|btc|bitcoin etf|spot bitcoin|bitcoin mining|bitcoin halving|bitcoin wallet|bitcoin exchange)\\b/i]
];

const USD_RULE = /\\b(us dollar|usd|federal reserve|fed(?:eral)? funds|fomc|powell|us treasury|treasury yields?|real yields?|us cpi|us pce|us inflation|us payrolls?|nonfarm payrolls?|us jobs report|us gdp|united states economy)\\b/i;
const MARKET_ORDER = ["XAUUSD", "EURUSD", "GBPUSD", "USDJPY", "USDCHF", "USDCAD", "AUDUSD", "NZDUSD", "BTCUSD"];
const LABELS = {
  XAUUSD: "Gold (XAUUSD)", EURUSD: "EURUSD", GBPUSD: "GBPUSD",
  USDJPY: "USDJPY", USDCHF: "USDCHF", USDCAD: "USDCAD",
  AUDUSD: "AUDUSD", NZDUSD: "NZDUSD", BTCUSD: "Bitcoin (BTCUSD)"
};

export function classifyMarketNews(item) {
  const text = [item?.title, item?.description].filter(v => typeof v === "string").join(" ");
  if (!text.trim()) return [];
  const matches = new Set();
  for (const [symbol, pattern] of RULES) {
    if (pattern.test(text)) matches.add(symbol);
  }
  if (USD_RULE.test(text)) {
    for (const symbol of MARKET_ORDER) matches.add(symbol);
  }
  return MARKET_ORDER.filter(symbol => matches.has(symbol));
}

export function filterMarketNews(items, requestedMarket = "ALL") {
  const requested = String(requestedMarket || "ALL").toUpperCase();
  const normalized = requested === "BTC" ? "BTCUSD"
    : requested === "GOLD" ? "XAUUSD" : requested;
  if (normalized === "ALL") {
    return (Array.isArray(items) ? items : []).filter(item => classifyMarketNews(item).length);
  }
  if (!MARKET_ORDER.includes(normalized)) return [];
  return (Array.isArray(items) ? items : []).filter(item =>
    classifyMarketNews(item).includes(normalized)
  );
}

export function newsInstrumentLabel(symbol) {
  return LABELS[symbol] || String(symbol || "Unknown");
}

export const NEWS_INSTRUMENTS = Object.freeze([...MARKET_ORDER]);
