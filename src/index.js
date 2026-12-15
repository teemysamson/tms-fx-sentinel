
const SYMBOLS = ["XAUUSD", "EURUSD", "GBPUSD", "USDJPY", "USDCHF", "USDCAD", "AUDUSD", "NZDUSD"];
const FOREX = SYMBOLS.filter(s => s !== "XAUUSD");
const API = "https://biquote.io/api";
const TELEGRAM = "https://api.telegram.org";
const ZONE = "Africa/Lagos";

const STRATEGY_VERSION = "TMS_V1_HISTORICAL_DIAGNOSTICS_4";

const TIMEFRAME_MS = {
  "15m": 900000,
  "1h": 3600000,
  "4h": 14400000
};

// Sweep settings
const SWEEP_LOOKBACK_H1 = 12;
const SWEEP_SWING_LOOKBACK = 10;
const MAX_SWEEP_AGE_H1 = 12;

async function fetchJSON(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`API error ${response.status}: ${url}`);
  return response.json();
}

async function sendMessage(token, chatId, message) {
  const response = await fetch(`${TELEGRAM}/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: String(message).slice(0, 4000),
      disable_web_page_preview: true
    })
  });
  if (!response.ok) throw new Error(`Telegram send failed: ${response.status}`);
  return response.json();
}

async function reply(env, chatId, message) {
  return sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, message);
}

async function replyLong(env, chatId, message) {
  const value = String(message);
  for (let i = 0; i < value.length; i += 3800) {
    await reply(env, chatId, value.slice(i, i + 3800));
  }
}

function formatTime(value) {
  if (!value) return "Time unavailable";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Time unavailable";
  return new Intl.DateTimeFormat("en-NG", {
    timeZone: ZONE,
    dateStyle: "medium",
    timeStyle: "short"
  }).format(date) + " WAT";
}

function num(value, digits = 5) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(digits) : "N/A";
}

function digitsFor(symbol) {
  return symbol === "XAUUSD" ? 2 : symbol.includes("JPY") ? 3 : 5;
}

function candleTime(candle) {
  const value = candle?.time;

  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }

  if (typeof value === "string") {
    const n = Number(value);
    if (value.trim() !== "" && Number.isFinite(n)) {
      return n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  return 0;
}

// USER STORAGE

function hasKV(env) {
  return !!env.ALERTS;
}

async function getUser(env, chatId) {
  if (!hasKV(env)) return null;
  const value = await env.ALERTS.get(`user:${chatId}`);
  return value ? JSON.parse(value) : null;
}

async function saveUser(env, chatId, user) {
  if (!hasKV(env)) throw new Error("ALERTS KV binding unavailable.");
  await env.ALERTS.put(`user:${chatId}`, JSON.stringify(user));
}

async function listSubscribers(env) {
  if (!hasKV(env)) return [];

  const result = await env.ALERTS.list({ prefix: "user:" });
  const subscribers = [];

  for (const key of result.keys || []) {
    const chatId = key.name.slice(5);
    const user = await getUser(env, chatId);
    if (user?.notifications === true) {
      subscribers.push({ chatId, user });
    }
  }

  return subscribers;
}

function uniqueList(list, max = 300) {
  return [...new Set(list || [])].slice(-max);
}

// MARKET DATA

async function getQuotes(symbols = SYMBOLS) {
  const params = new URLSearchParams();
  for (const symbol of symbols) params.append("symbols", symbol);

  const data = await fetchJSON(`${API}/latest?${params}`);

  if (Array.isArray(data)) return data;
  if (Array.isArray(data.data)) return data.data;
  if (Array.isArray(data.quotes)) return data.quotes;

  if (data && typeof data === "object") {
    return Object.entries(data).map(([symbol, q]) => ({
      symbol,
      ...q
    }));
  }

  return [];
}

function quoteMessage(q) {
  const symbol = q.symbol || "Unknown";
  const digits = digitsFor(symbol);

  if (q.stale || !Number.isFinite(Number(q.mid))) {
    return `${symbol}: Quote unavailable or stale`;
  }

  const change = Number(q.dayDiffPercent);

  return [
    symbol,
    `Price: ${num(q.mid, digits)}`,
    `Bid: ${num(q.bid, digits)}`,
    `Ask: ${num(q.ask, digits)}`,
    `Direction: ${q.direction || "UNKNOWN"}`,
    `Daily change: ${Number.isFinite(change) ? change.toFixed(2) + "%" : "N/A"}`,
    `Market: ${q.marketState || "UNKNOWN"}`,
    `Source: ${q.source || "Unknown"}`,
    `Updated: ${formatTime(q.timestamp)}`
  ].join("\n");
}

async function marketMessage(symbols) {
  const quotes = await getQuotes(symbols);
  return quotes.length
    ? quotes.map(quoteMessage).join("\n\n")
    : "No market quotes are available right now.";
}

// NEWS AND CALENDAR

async function getNews() {
  const data = await fetchJSON(
    `${API}/news/market?language=en&country=US&maxResults=10`
  );

  if (Array.isArray(data)) return data;
  return data.articles || data.results || [];
}

function newsKey(item) {
  return item.url || [
    item.title,
    item.publisher,
    item.publishedDate
  ].join("|");
}

function newsMessage(item) {
  return [
    "📰 MARKET NEWS",
    "",
    item.title || "Untitled news",
    item.description || "",
    `Publisher: ${item.publisher || "Unknown"}`,
    `Published: ${formatTime(item.publishedDate)}`,
    item.url || ""
  ].filter(Boolean).join("\n");
}

async function getCalendar() {
  const data = await fetchJSON(
    `${API}/calendar/upcoming?importance=high&limit=20`
  );
  return Array.isArray(data) ? data : data.events || [];
}

function eventKey(event) {
  return event.id || event.eventId ||
    [event.name, event.countryCode, event.time].join("|");
}

function compare(actual, forecast) {
  if (actual == null || forecast == null) {
    return "Comparison unavailable";
  }

  const a = Number(actual);
  const f = Number(forecast);

  if (!Number.isFinite(a) || !Number.isFinite(f)) {
    return "Comparison unavailable";
  }

  return a > f ? "Above forecast" :
    a < f ? "Below forecast" : "In line with forecast";
}

function calendarMessage(event) {
  const released = event.actual != null;

  return [
    released ? "📊 ECONOMIC DATA RELEASED" : "📅 HIGH-IMPACT ECONOMIC EVENT",
    "",
    `Event: ${event.name || "Unknown event"}`,
    `Currency/Country: ${event.currency || event.countryCode || "Unknown"}`,
    `Importance: ${event.importance || "High"}`,
    `Time: ${formatTime(event.time)}`,
    `Actual: ${event.actual ?? "Not released"}`,
    `Forecast: ${event.forecast ?? "Unavailable"}`,
    `Previous: ${event.previous ?? "Unavailable"}`,
    released ? `Result: ${compare(event.actual, event.forecast)}` : "",
    event.sourceUrl || ""
  ].filter(Boolean).join("\n");
}

// NOTIFICATIONS

async function activateNotifications(env, chatId) {
  const user = await getUser(env, chatId) || {};
  const [news, events] = await Promise.all([getNews(), getCalendar()]);

  user.notifications = true;
  user.newsSeen = uniqueList(news.map(newsKey));
  user.eventSeen = uniqueList(
    events.filter(e => e.actual != null).map(eventKey)
  );
  user.alertedEvents = [];
  user.releasedEvents = [];
  user.createdAt ||= new Date().toISOString();

  await saveUser(env, chatId, user);

  return [
    "🔔 AUTOMATIC NOTIFICATIONS ACTIVATED",
    "",
    "News monitoring: ON",
    "High-impact calendar: ON",
    "Economic release alerts: ON",
    "Check interval: 5 minutes",
    "",
    "Existing news and released events are the starting baseline.",
    "Technical BUY/SELL notifications: OFF",
    "Use /stopnotify to switch OFF."
  ].join("\n");
}

async function notifyUser(env, chatId, message) {
  try {
    await reply(env, chatId, message);
  } catch (error) {
    console.error("Notification failed:", error.message);
  }
}

async function runScheduled(env) {
  if (!hasKV(env)) return;

  const subscribers = await listSubscribers(env);
  if (!subscribers.length) return;

  let news, events;

  try {
    [news, events] = await Promise.all([getNews(), getCalendar()]);
  } catch (error) {
    console.error("Scheduled data fetch failed:", error.message);
    return;
  }

  const now = Date.now();

  for (const { chatId, user } of subscribers) {
    user.newsSeen ||= [];
    user.eventSeen ||= [];
    user.alertedEvents ||= [];
    user.releasedEvents ||= [];

    for (const item of news) {
      const key = newsKey(item);
      if (!user.newsSeen.includes(key)) {
        await notifyUser(env, chatId, newsMessage(item));
        user.newsSeen.push(key);
      }
    }

    for (const event of events) {
      const key = eventKey(event);
      const eventTime = new Date(event.time).getTime();
      if (!Number.isFinite(eventTime)) continue;

      const released = event.actual != null;

      if (
        !released &&
        eventTime >= now &&
        eventTime - now <= 1800000 &&
        !user.alertedEvents.includes(key)
      ) {
        await notifyUser(env, chatId, calendarMessage(event));
        user.alertedEvents.push(key);
      }

      if (released && !user.releasedEvents.includes(key)) {
        await notifyUser(env, chatId, calendarMessage(event));
        user.releasedEvents.push(key);
      }
    }

    user.newsSeen = uniqueList(user.newsSeen);
    user.eventSeen = uniqueList(user.eventSeen);
    user.alertedEvents = uniqueList(user.alertedEvents);
    user.releasedEvents = uniqueList(user.releasedEvents);

    await saveUser(env, chatId, user);
  }
}

// HISTORICAL CANDLES

async function getCandles(symbol, interval, limit = 1000) {
  const url =
    `${API}/${symbol}/ohlc?interval=${encodeURIComponent(interval)}&limit=${limit}`;

  const data = await fetchJSON(url);

  const raw = Array.isArray(data)
    ? data
    : Array.isArray(data?.bars)
      ? data.bars
      : Array.isArray(data?.data?.bars)
        ? data.data.bars
        : null;

  if (!raw) {
    throw new Error(`${symbol} ${interval}: API response has no bars array.`);
  }

  const bars = raw
    .filter(b => b && b.isOpen !== true)
    .map(b => ({
      time: b.openTime ?? b.time ?? b.timestamp,
      open: Number(b.open),
      high: Number(b.high),
      low: Number(b.low),
      close: Number(b.close)
    }))
    .filter(b =>
      candleTime(b) > 0 &&
      [b.open, b.high, b.low, b.close].every(Number.isFinite) &&
      b.high >= b.low &&
      b.high >= Math.max(b.open, b.close) &&
      b.low <= Math.min(b.open, b.close)
    )
    .sort((a, b) => candleTime(a) - candleTime(b));

  const unique = [];
  const seen = new Set();

  for (const bar of bars) {
    const key = candleTime(bar);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(bar);
    }
  }

  if (!unique.length) {
    throw new Error(`${symbol} ${interval}: API returned zero valid closed candles.`);
  }

  return unique;
}

function ema(values, period) {
  if (values.length < period) return null;

  const k = 2 / (period + 1);
  let result = values.slice(0, period).reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    result = values[i] * k + result * (1 - k);
  }

  return result;
}

function atr(bars, period = 14) {
  if (bars.length < period + 1) return null;

  const ranges = [];

  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const p = bars[i - 1];

    ranges.push(Math.max(
      b.high - b.low,
      Math.abs(b.high - p.close),
      Math.abs(b.low - p.close)
    ));
  }

  return ranges.slice(-period).reduce((a, b) => a + b, 0) / period;
}

function findSwings(bars, strength = 2) {
  const highs = [];
  const lows = [];

  for (let i = strength; i < bars.length - strength; i++) {
    let isHigh = true;
    let isLow = true;

    for (let j = 1; j <= strength; j++) {
      if (
        bars[i].high <= bars[i - j].high ||
        bars[i].high <= bars[i + j].high
      ) isHigh = false;

      if (
        bars[i].low >= bars[i - j].low ||
        bars[i].low >= bars[i + j].low
      ) isLow = false;
    }

    if (isHigh) highs.push({ index: i, price: bars[i].high });
    if (isLow) lows.push({ index: i, price: bars[i].low });
  }

  return { highs, lows };
}

// H1 MARKET STRUCTURE

function getStructure(bars) {
  if (!Array.isArray(bars) || bars.length < 10) {
    return { direction: "UNKNOWN", reason: "Insufficient candles" };
  }

  let latestBreak = null;
  const start = Math.max(5, bars.length - 10);

  for (let i = start; i < bars.length; i++) {
    const swings = findSwings(bars.slice(0, i), 2);
    const candle = bars[i];
    const previous = bars[i - 1];

    const lastHigh = swings.highs.at(-1);
    const lastLow = swings.lows.at(-1);

    if (
      lastHigh &&
      previous.close <= lastHigh.price &&
      candle.close > lastHigh.price
    ) {
      latestBreak = {
        direction: "BULLISH",
        level: lastHigh.price,
        index: i,
        type: "BOS"
      };
    }

    if (
      lastLow &&
      previous.close >= lastLow.price &&
      candle.close < lastLow.price
    ) {
      latestBreak = {
        direction: "BEARISH",
        level: lastLow.price,
        index: i,
        type: "BOS"
      };
    }
  }

  if (latestBreak) return latestBreak;

  const swings = findSwings(bars, 2);

  if (swings.highs.length < 2 || swings.lows.length < 2) {
    return {
      direction: "UNKNOWN",
      reason: "Insufficient confirmed swings"
    };
  }

  const previousHigh = swings.highs.at(-2).price;
  const latestHigh = swings.highs.at(-1).price;
  const previousLow = swings.lows.at(-2).price;
  const latestLow = swings.lows.at(-1).price;

  if (latestHigh > previousHigh && latestLow > previousLow) {
    return { direction: "BULLISH", high: latestHigh, low: latestLow, type: "HH/HL" };
  }

  if (latestHigh < previousHigh && latestLow < previousLow) {
    return { direction: "BEARISH", high: latestHigh, low: latestLow, type: "LH/LL" };
  }

  return { direction: "RANGE", high: latestHigh, low: latestLow, type: "RANGING" };
}

// LIQUIDITY SWEEP DETECTION — V4

function detectLiquiditySweep(bars) {
  if (!Array.isArray(bars) || bars.length < 20) return null;

  // Search the latest 12 completed H1 candles.
  // The newest qualifying sweep takes priority.
  const start = Math.max(10, bars.length - SWEEP_LOOKBACK_H1);

  for (let i = bars.length - 1; i >= start; i--) {
    const candle = bars[i];
    const swings = findSwings(bars.slice(0, i), 2);

    // Only consider the most recent confirmed swing levels.
    const recentHighs = swings.highs.slice(-SWEEP_SWING_LOOKBACK);
    const recentLows = swings.lows.slice(-SWEEP_SWING_LOOKBACK);

    const sweptHigh = recentHighs
      .filter(s => candle.high > s.price && candle.close < s.price)
      .at(-1);

    const sweptLow = recentLows
      .filter(s => candle.low < s.price && candle.close > s.price)
      .at(-1);

    const ageBars = bars.length - 1 - i;

    if (ageBars > MAX_SWEEP_AGE_H1) continue;

    const common = {
      index: i,
      time: candleTime(candle),
      ageBars,
      candleHigh: candle.high,
      candleLow: candle.low,
      candleClose: candle.close
    };

    // A candle sweeping both sides is ambiguous.
    if (sweptHigh && sweptLow) {
      return {
        ...common,
        direction: "AMBIGUOUS",
        sweptHigh: true,
        sweptLow: true,
        highLevel: sweptHigh.price,
        lowLevel: sweptLow.price,
        highExtreme: candle.high,
        lowExtreme: candle.low,
        reason: "Both liquidity sides swept by the same candle."
      };
    }

    // Sell-side liquidity sweep: bullish reversal candidate.
    if (sweptLow) {
      return {
        ...common,
        direction: "BULLISH",
        sweptHigh: false,
        sweptLow: true,
        level: sweptLow.price,
        extreme: candle.low,
        reason: "Previous swing low swept and candle closed back above."
      };
    }

    // Buy-side liquidity sweep: bearish reversal candidate.
    if (sweptHigh) {
      return {
        ...common,
        direction: "BEARISH",
        sweptHigh: true,
        sweptLow: false,
        level: sweptHigh.price,
        extreme: candle.high,
        reason: "Previous swing high swept and candle closed back below."
      };
    }
  }

  return null;
}

// Require the M15 confirmation candle to begin after the H1 sweep candle
// has closed. This prevents a signal from using a sweep that has not yet
// completed at the time of the M15 confirmation.

function isM15AfterSweep(m15, sweep) {
  if (!Array.isArray(m15) || !m15.length || !sweep?.time) return false;

  const latestM15 = m15.at(-1);
  const latestM15Open = candleTime(latestM15);

  return latestM15Open >= sweep.time + TIMEFRAME_MS["1h"];
}

function hasDisplacement(bars, side) {
  if (bars.length < 22) return false;

  const recent = bars.at(-1);
  const previous = bars.slice(-21, -1);

  const averageBody = previous.reduce(
    (sum, b) => sum + Math.abs(b.close - b.open),
    0
  ) / previous.length;

  const body = Math.abs(recent.close - recent.open);

  if (!averageBody || body < averageBody * 1.2) return false;

  return side === "BUY"
    ? recent.close > recent.open
    : recent.close < recent.open;
}

function detectFVG(bars, side) {
  if (bars.length < 10) return null;

  const lastIndex = bars.length - 1;
  const last = bars[lastIndex];
  const start = Math.max(2, lastIndex - 25);

  for (let i = lastIndex - 2; i >= start; i--) {
    const first = bars[i - 2];
    const middle = bars[i - 1];
    const third = bars[i];

    if (side === "BUY") {
      const low = first.high;
      const high = third.low;

      if (high <= low || middle.close <= middle.open) continue;
      if (bars.slice(i + 1, lastIndex).some(b => b.low <= low)) continue;

      if (
        last.low <= high &&
        last.close > high &&
        last.close > last.open
      ) return { low, high };
    }

    if (side === "SELL") {
      const low = third.high;
      const high = first.low;

      if (high <= low || middle.close >= middle.open) continue;
      if (bars.slice(i + 1, lastIndex).some(b => b.high >= high)) continue;

      if (
        last.high >= low &&
        last.close < low &&
        last.close < last.open
      ) return { low, high };
    }
  }

  return null;
}

function getTrend(bars) {
  const closes = bars.map(b => b.close);
  const currentEMA = ema(closes, 100);
  const olderEMA = ema(closes.slice(0, -10), 100);

  if (currentEMA === null || olderEMA === null) return "UNKNOWN";

  const last = bars.at(-1);

  if (last.close > currentEMA && currentEMA > olderEMA) return "BULLISH";
  if (last.close < currentEMA && currentEMA < olderEMA) return "BEARISH";

  return "NEUTRAL";
}

function createSetup(h4, h1, m15) {
  if (h4.length < 110 || h1.length < 40 || m15.length < 40) return null;

  const trend = getTrend(h4);
  const structure = getStructure(h1);
  const sweep = detectLiquiditySweep(h1);
  const volatility = atr(m15, 14);
  const last = m15.at(-1);

  if (!volatility || volatility <= 0 || !last) return null;

  let side = "WAIT";

  if (
    trend === "BULLISH" &&
    structure.direction === "BULLISH" &&
    sweep?.direction === "BULLISH"
  ) side = "BUY";

  if (
    trend === "BEARISH" &&
    structure.direction === "BEARISH" &&
    sweep?.direction === "BEARISH"
  ) side = "SELL";

  if (side === "WAIT") {
    return {
      side, trend, structure, sweep,
      displacement: false,
      fvg: null,
      reason: "Trend, structure and sweep are not aligned."
    };
  }

  if (!isM15AfterSweep(m15, sweep)) {
    return {
      side: "WAIT",
      trend,
      structure,
      sweep,
      displacement: false,
      fvg: null,
      reason: "M15 confirmation candle did not begin after the H1 sweep candle closed."
    };
  }

  const displacement = hasDisplacement(m15, side);
  const fvg = displacement ? detectFVG(m15, side) : null;

  if (!displacement || !fvg) {
    return {
      side: "WAIT", trend, structure, sweep,
      displacement, fvg,
      reason: !displacement
        ? "M15 displacement not detected."
        : "M15 FVG retest not detected."
    };
  }

  const entry = last.close;
  const recent = m15.slice(-6);
  const recentLow = Math.min(...recent.map(b => b.low));
  const recentHigh = Math.max(...recent.map(b => b.high));

  const stop = side === "BUY"
    ? Math.min(recentLow, sweep.extreme, fvg.low) - volatility * 0.15
    : Math.max(recentHigh, sweep.extreme, fvg.high) + volatility * 0.15;

  const risk = Math.abs(entry - stop);

  if (!Number.isFinite(risk) || risk <= 0 || risk > volatility * 5) {
    return {
      side, trend, structure, sweep, displacement, fvg,
      reason: "Risk validation failed."
    };
  }

  const target = side === "BUY"
    ? entry + risk * 2
    : entry - risk * 2;

  return {
    side, trend, structure, sweep, displacement, fvg,
    entry, stop, target, risk, volatility
  };
}

// MARKET ANALYSIS

async function analyzeMarket(symbol) {
  if (!SYMBOLS.includes(symbol)) return "Unsupported symbol. Use /market.";

  try {
    const [h4, h1, m15] = await Promise.all([
      getCandles(symbol, "4h"),
      getCandles(symbol, "1h"),
      getCandles(symbol, "15m")
    ]);

    const setup = createSetup(h4, h1, m15);
    const d = digitsFor(symbol);

    if (!setup) {
      return `⚠️ ${symbol}: Insufficient valid candle history or volatility.`;
    }

    if (setup.side === "WAIT") {
      return [
        `📊 TMS FX SENTINEL — ${symbol}`,
        `H4: ${setup.trend}`,
        `H1: ${setup.structure.direction}`,
        `H1 structure type: ${setup.structure.type || "Not confirmed"}`,
        `Sweep: ${setup.sweep?.direction || "Not detected"}`,
        `Sweep age: ${setup.sweep ? setup.sweep.ageBars + " H1 bars" : "N/A"}`,
        `Sweep level: ${setup.sweep?.level != null ? num(setup.sweep.level, d) : "N/A"}`,
        `Sweep time: ${setup.sweep?.time ? formatTime(setup.sweep.time) : "N/A"}`,
        `M15 displacement: ${setup.displacement ? "Yes" : "No"}`,
        `M15 FVG: ${setup.fvg ? "Yes" : "No"}`,
        "",
        "⏸️ DECISION: WAIT",
        setup.reason
      ].join("\n");
    }

    return [
      `📊 TMS FX SENTINEL — ${symbol}`,
      `⚠️ EXPERIMENTAL SETUP: ${setup.side}`,
      `H4 trend: ${setup.trend}`,
      `H1 structure: ${setup.structure.direction}`,
      `H1 structure type: ${setup.structure.type || "Not specified"}`,
      `H1 sweep: ${setup.sweep.direction}`,
      `Sweep age: ${setup.sweep.ageBars} H1 bars`,
      `Sweep time: ${formatTime(setup.sweep.time)}`,
      `FVG: ${setup.fvg.low.toFixed(d)} - ${setup.fvg.high.toFixed(d)}`,
      `Entry: ${setup.entry.toFixed(d)}`,
      `Stop loss: ${setup.stop.toFixed(d)}`,
      `Take profit: ${setup.target.toFixed(d)}`,
      "Risk/reward: 1:2",
      "",
      "Experimental research only. No orders are placed."
    ].join("\n");
  } catch (error) {
    console.error("Analysis error:", error.message);
    return `⚠️ ${symbol}: Analysis unavailable.\n${error.message}`;
  }
}

async function scanAllMarkets() {
  const results = [];

  for (const symbol of SYMBOLS) {
    results.push(await analyzeMarket(symbol));
  }

  return [
    "📡 TMS FX SENTINEL — FULL MARKET SCAN",
    "",
    results.join("\n\n━━━━━━━━━━━━━━\n\n"),
    "",
    "All signals are experimental. WAIT means conditions were not fully confirmed."
  ].join("\n");
}

// HISTORICAL BACKTESTING

function closedHistoryAt(bars, timeframe, signalCloseTime) {
  const duration = TIMEFRAME_MS[timeframe];
  return bars.filter(bar => candleTime(bar) + duration <= signalCloseTime);
}

async function getBacktestCandles(symbol) {
  const [h4, h1, m15] = await Promise.all([
    getCandles(symbol, "4h"),
    getCandles(symbol, "1h"),
    getCandles(symbol, "15m")
  ]);

  return { h4, h1, m15 };
}

async function backtestSymbol(symbol) {
  const { h4, h1, m15 } = await getBacktestCandles(symbol);

  const diagnostics = {
    h4Candles: h4.length,
    h1Candles: h1.length,
    m15Candles: m15.length,
    evaluated: 0,
    insufficientHistory: 0,

    trendRejected: 0,
    structureRejected: 0,
    sweepRejected: 0,
    sweepTimingRejected: 0,
    displacementRejected: 0,
    fvgRejected: 0,
    invalidRisk: 0,

    trendBullish: 0,
    trendBearish: 0,
    trendNeutral: 0,
    trendUnknown: 0,

    h1Bullish: 0,
    h1Bearish: 0,
    h1Range: 0,
    h1Unknown: 0,

    alignedTrendStructure: 0,

    sweepBullish: 0,
    sweepBearish: 0,
    sweepAmbiguous: 0,
    sweepNone: 0,

    sweepAgeTotal: 0,
    sweepAgeMax: 0,

    alignedBullishSweep: 0,
    alignedBullishOppositeSweep: 0,
    alignedBullishNoSweep: 0,
    alignedBullishAmbiguous: 0,

    alignedBearishSweep: 0,
    alignedBearishOppositeSweep: 0,
    alignedBearishNoSweep: 0,
    alignedBearishAmbiguous: 0,

    buySetups: 0,
    sellSetups: 0
  };

  if (h4.length < 110 || h1.length < 40 || m15.length < 45) {
    return {
      symbol,
      error: "Not enough valid historical candles.",
      diagnostics
    };
  }

  let wins = 0;
  let losses = 0;
  let unresolved = 0;
  let skipped = 0;
  let netR = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let equity = 0;
  let peak = 0;
  let maxDrawdown = 0;
  let lastExitIndex = -1;

  const trades = [];

  for (let i = 40; i < m15.length - 1; i++) {
    if (i <= lastExitIndex) continue;

    const signalBar = m15[i];
    const closeTime = candleTime(signalBar) + TIMEFRAME_MS["15m"];

    const h4History = closedHistoryAt(h4, "4h", closeTime);
    const h1History = closedHistoryAt(h1, "1h", closeTime);
    const m15History = m15.slice(0, i + 1);

    if (
      h4History.length < 110 ||
      h1History.length < 40 ||
      m15History.length < 40
    ) {
      diagnostics.insufficientHistory++;
      continue;
    }

    diagnostics.evaluated++;

    const trend = getTrend(h4History);
    const structure = getStructure(h1History);
    const sweep = detectLiquiditySweep(h1History);

    if (trend === "BULLISH") diagnostics.trendBullish++;
    else if (trend === "BEARISH") diagnostics.trendBearish++;
    else if (trend === "NEUTRAL") diagnostics.trendNeutral++;
    else diagnostics.trendUnknown++;

    if (structure.direction === "BULLISH") diagnostics.h1Bullish++;
    else if (structure.direction === "BEARISH") diagnostics.h1Bearish++;
    else if (structure.direction === "RANGE") diagnostics.h1Range++;
    else diagnostics.h1Unknown++;

    if (sweep?.direction === "BULLISH") diagnostics.sweepBullish++;
    else if (sweep?.direction === "BEARISH") diagnostics.sweepBearish++;
    else if (sweep?.direction === "AMBIGUOUS") diagnostics.sweepAmbiguous++;
    else diagnostics.sweepNone++;

    if (sweep) {
      diagnostics.sweepAgeTotal += sweep.ageBars;
      diagnostics.sweepAgeMax = Math.max(
        diagnostics.sweepAgeMax,
        sweep.ageBars
      );
    }

    if (trend !== "BULLISH" && trend !== "BEARISH") {
      diagnostics.trendRejected++;
      continue;
    }

    if (structure.direction !== trend) {
      diagnostics.structureRejected++;
      continue;
    }

    diagnostics.alignedTrendStructure++;

    if (trend === "BULLISH") {
      if (sweep?.direction === "BULLISH") {
        diagnostics.alignedBullishSweep++;
      } else if (sweep?.direction === "BEARISH") {
        diagnostics.alignedBullishOppositeSweep++;
      } else if (sweep?.direction === "AMBIGUOUS") {
        diagnostics.alignedBullishAmbiguous++;
      } else {
        diagnostics.alignedBullishNoSweep++;
      }
    }

    if (trend === "BEARISH") {
      if (sweep?.direction === "BEARISH") {
        diagnostics.alignedBearishSweep++;
      } else if (sweep?.direction === "BULLISH") {
        diagnostics.alignedBearishOppositeSweep++;
      } else if (sweep?.direction === "AMBIGUOUS") {
        diagnostics.alignedBearishAmbiguous++;
      } else {
        diagnostics.alignedBearishNoSweep++;
      }
    }

    // The most recent qualifying sweep must agree with the trend.
    // Do not fall back to an older sweep when a newer opposite sweep exists.

    if (sweep?.direction !== trend) {
      diagnostics.sweepRejected++;
      continue;
    }

    // Do not use an M15 candle that began before the H1 sweep candle closed.
    if (!isM15AfterSweep(m15History, sweep)) {
      diagnostics.sweepTimingRejected++;
      continue;
    }

    const side = trend === "BULLISH" ? "BUY" : "SELL";

    if (!hasDisplacement(m15History, side)) {
      diagnostics.displacementRejected++;
      continue;
    }

    const fvg = detectFVG(m15History, side);

    if (!fvg) {
      diagnostics.fvgRejected++;
      continue;
    }

    const setup = createSetup(h4History, h1History, m15History);

    if (!setup) {
      skipped++;
      continue;
    }

    if (setup.reason === "Risk validation failed.") {
      diagnostics.invalidRisk++;
      continue;
    }

    if (setup.side !== "BUY" && setup.side !== "SELL") {
      skipped++;
      continue;
    }

    if (setup.side === "BUY") diagnostics.buySetups++;
    else diagnostics.sellSetups++;

    const { entry, stop, target, risk } = setup;

    if (![entry, stop, target, risk].every(Number.isFinite) || risk <= 0) {
      diagnostics.invalidRisk++;
      continue;
    }

    let outcome = null;
    let exitIndex = -1;

    for (let j = i + 1; j < m15.length; j++) {
      const bar = m15[j];

      const hitStop = setup.side === "BUY"
        ? bar.low <= stop
        : bar.high >= stop;

      const hitTarget = setup.side === "BUY"
        ? bar.high >= target
        : bar.low <= target;

      if (hitStop) {
        outcome = "LOSS";
        exitIndex = j;
        break;
      }

      if (hitTarget) {
        outcome = "WIN";
        exitIndex = j;
        break;
      }
    }

    if (!outcome) {
      unresolved++;
      lastExitIndex = m15.length - 1;
      break;
    }

    const resultR = outcome === "WIN" ? 2 : -1;

    trades.push({
      side: setup.side,
      entryTime: signalBar.time,
      outcome,
      resultR
    });

    if (outcome === "WIN") {
      wins++;
      grossWinR += 2;
    } else {
      losses++;
      grossLossR += 1;
    }

    netR += resultR;
    equity += resultR;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
    lastExitIndex = exitIndex;
  }

  const closedTrades = wins + losses;
  const winRate = closedTrades ? wins / closedTrades * 100 : 0;

  const profitFactor = grossLossR > 0
    ? grossWinR / grossLossR
    : grossWinR > 0
      ? null
      : 0;

  const expectancy = closedTrades ? netR / closedTrades : 0;

  const averageSweepAge = (
    diagnostics.sweepBullish +
    diagnostics.sweepBearish +
    diagnostics.sweepAmbiguous
  ) > 0
    ? diagnostics.sweepAgeTotal / (
      diagnostics.sweepBullish +
      diagnostics.sweepBearish +
      diagnostics.sweepAmbiguous
    )
    : 0;

  return {
    symbol,
    wins,
    losses,
    unresolved,
    skipped,
    closedTrades,
    winRate,
    profitFactor,
    netR,
    expectancy,
    maxDrawdown,
    averageSweepAge,
    diagnostics,
    trades
  };
}

function backtestReport(result) {
  if (result.error) {
    return [
      `⚠️ BACKTEST — ${result.symbol}`,
      result.error,
      "",
      `H4 candles: ${result.diagnostics.h4Candles}`,
      `H1 candles: ${result.diagnostics.h1Candles}`,
      `M15 candles: ${result.diagnostics.m15Candles}`
    ].join("\n");
  }

  const d = result.diagnostics;

  return [
    `📊 BACKTEST — ${result.symbol}`,
    `Engine: ${STRATEGY_VERSION}`,
    "",
    `H4 candles loaded: ${d.h4Candles}`,
    `H1 candles loaded: ${d.h1Candles}`,
    `M15 candles loaded: ${d.m15Candles}`,
    "",
    `Bars evaluated: ${d.evaluated}`,
    `Insufficient history: ${d.insufficientHistory}`,
    "",
    "H4 TREND DISTRIBUTION",
    `Bullish: ${d.trendBullish}`,
    `Bearish: ${d.trendBearish}`,
    `Neutral: ${d.trendNeutral}`,
    `Unknown: ${d.trendUnknown}`,
    "",
    "H1 STRUCTURE DISTRIBUTION",
    `Bullish: ${d.h1Bullish}`,
    `Bearish: ${d.h1Bearish}`,
    `Range: ${d.h1Range}`,
    `Unknown: ${d.h1Unknown}`,
    "",
    `Trend rejected: ${d.trendRejected}`,
    `Structure rejected: ${d.structureRejected}`,
    `Trend/structure aligned: ${d.alignedTrendStructure}`,
    "",
    "H1 LIQUIDITY SWEEPS — ALL EVALUATED BARS",
    `Bullish sweeps: ${d.sweepBullish}`,
    `Bearish sweeps: ${d.sweepBearish}`,
    `Ambiguous both-side sweeps: ${d.sweepAmbiguous}`,
    `No sweep: ${d.sweepNone}`,
    `Maximum sweep age: ${d.sweepAgeMax} H1 bars`,
    `Average sweep age: ${result.averageSweepAge.toFixed(2)} H1 bars`,
    "",
    "SWEEPS DURING BULLISH ALIGNMENT",
    `Correct bullish sweeps: ${d.alignedBullishSweep}`,
    `Opposite bearish sweeps: ${d.alignedBullishOppositeSweep}`,
    `Ambiguous sweeps: ${d.alignedBullishAmbiguous}`,
    `No sweep: ${d.alignedBullishNoSweep}`,
    "",
    "SWEEPS DURING BEARISH ALIGNMENT",
    `Correct bearish sweeps: ${d.alignedBearishSweep}`,
    `Opposite bullish sweeps: ${d.alignedBearishOppositeSweep}`,
    `Ambiguous sweeps: ${d.alignedBearishAmbiguous}`,
    `No sweep: ${d.alignedBearishNoSweep}`,
    "",
    `Sweep rejected: ${d.sweepRejected}`,
    `Sweep timing rejected: ${d.sweepTimingRejected}`,
    `Displacement rejected: ${d.displacementRejected}`,
    `FVG rejected: ${d.fvgRejected}`,
    `Invalid risk: ${d.invalidRisk}`,
    "",
    `BUY setups: ${d.buySetups}`,
    `SELL setups: ${d.sellSetups}`,
    "",
    `Closed trades: ${result.closedTrades}`,
    `Wins: ${result.wins}`,
    `Losses: ${result.losses}`,
    `Unresolved: ${result.unresolved}`,
    `Skipped: ${result.skipped}`,
    "",
    `Win rate: ${result.winRate.toFixed(2)}%`,
    `Profit factor: ${result.profitFactor === null ? "N/A" : result.profitFactor.toFixed(2)}`,
    `Net result: ${result.netR.toFixed(2)}R`,
    `Expectancy: ${result.expectancy.toFixed(3)}R`,
    `Maximum drawdown: ${result.maxDrawdown.toFixed(2)}R`,
    "",
    "Entry: Signal candle close",
    "Exit: First SL or TP touch on later candles",
    "Same-candle SL/TP: Stop loss first",
    "Trading costs are not included.",
    "Historical results do not guarantee future performance."
  ].join("\n");
}

async function backtestAll() {
  const reports = [];

  for (const symbol of SYMBOLS) {
    try {
      reports.push(backtestReport(await backtestSymbol(symbol)));
    } catch (error) {
      reports.push(`⚠️ ${symbol}: ${error.message}`);
    }
  }

  return [
    "📡 TMS FX SENTINEL — FULL BACKTEST",
    "",
    reports.join("\n\n━━━━━━━━━━━━━━\n\n")
  ].join("\n");
}

// TELEGRAM COMMANDS

async function handleCommand(env, update) {
  const message = update.message;
  if (!message || !message.text) return;

  const chatId = message.chat.id;
  const parts = message.text.trim().split(/\s+/);
  const command = parts[0].split("@")[0].toLowerCase();
  const argument = (parts[1] || "").toUpperCase();

  try {
    if (command === "/start") {
      const user = await getUser(env, chatId) || {};
      user.chatId = String(chatId);
      user.started = true;
      await saveUser(env, chatId, user);

      return reply(env, chatId, [
        "👋 WELCOME TO TMS FX SENTINEL",
        "",
        "/market — All prices",
        "/gold — Gold price",
        "/forex — Forex prices",
        "/news — Market news",
        "/calendar — Economic calendar",
        "/analyze XAUUSD — Analyse instrument",
        "/scan — Scan all eight instruments",
        "/backtest XAUUSD — Backtest one instrument",
        "/backtest all — Backtest all instruments",
        "/signals — Strategy status",
        "/autonotify — Activate alerts",
        "/stopnotify — Stop alerts",
        "/notifystatus — Alert status",
        "/status — Bot status",
        "/help — Commands"
      ].join("\n"));
    }

    if (command === "/help") {
      return reply(env, chatId, [
        "📖 TMS FX SENTINEL COMMANDS",
        "",
        "/market",
        "/gold",
        "/forex",
        "/news",
        "/calendar",
        "/analyze XAUUSD",
        "/scan",
        "/backtest XAUUSD",
        "/backtest all",
        "/signals",
        "/autonotify",
        "/stopnotify",
        "/notifystatus",
        "/status"
      ].join("\n"));
    }

    if (command === "/market") {
      return replyLong(env, chatId, await marketMessage(SYMBOLS));
    }

    if (command === "/gold") {
      return reply(env, chatId, await marketMessage(["XAUUSD"]));
    }

    if (command === "/forex") {
      return replyLong(env, chatId, await marketMessage(FOREX));
    }

    if (command === "/news") {
      const news = await getNews();
      return replyLong(
        env,
        chatId,
        news.length
          ? news.slice(0, 5).map(newsMessage).join("\n\n──────────\n\n")
          : "No market news available."
      );
    }

    if (command === "/calendar") {
      const events = await getCalendar();
      return replyLong(
        env,
        chatId,
        events.length
          ? events.slice(0, 10).map(calendarMessage).join("\n\n──────────\n\n")
          : "No high-impact events available."
      );
    }

    if (command === "/analyze") {
      return reply(env, chatId, await analyzeMarket(argument || "XAUUSD"));
    }

    if (command === "/scan") {
      return replyLong(env, chatId, await scanAllMarkets());
    }

    if (command === "/backtest") {
      if (argument === "ALL") {
        await reply(env, chatId, "⏳ Starting full backtest. This may take a while.");
        return replyLong(env, chatId, await backtestAll());
      }

      const symbol = argument || "XAUUSD";

      if (!SYMBOLS.includes(symbol)) {
        return reply(
          env,
          chatId,
          "Unsupported symbol. Use /backtest XAUUSD or /backtest EURUSD."
        );
      }

      await reply(
        env,
        chatId,
        `⏳ Running ${STRATEGY_VERSION} backtest for ${symbol}...`
      );

      return replyLong(
        env,
        chatId,
        backtestReport(await backtestSymbol(symbol))
      );
    }

    if (command === "/autonotify") {
      return reply(env, chatId, await activateNotifications(env, chatId));
    }

    if (command === "/stopnotify") {
      const user = await getUser(env, chatId) || {};
      user.notifications = false;
      await saveUser(env, chatId, user);

      return reply(
        env,
        chatId,
        "🔕 Notifications stopped. Use /autonotify to reactivate."
      );
    }

    if (command === "/notifystatus") {
      const user = await getUser(env, chatId);
      return reply(env, chatId, [
        `Automatic notifications: ${user?.notifications ? "ON 🟢" : "OFF 🔴"}`,
        "News/calendar checks: Every 5 minutes",
        "Technical signals: OFF"
      ].join("\n"));
    }

    if (command === "/signals") {
      return reply(env, chatId, [
        "📊 TMS SENTINEL STRATEGY ENGINE",
        "",
        `Engine version: ${STRATEGY_VERSION}`,
        "Strategy: ICT / SMC-inspired confluence",
        "H4: Trend filter",
        "H1: Structure and liquidity sweep",
        "M15: Displacement and FVG retest",
        "H1 sweep search: 12 completed candles",
        "H1 sweep freshness: Maximum 12 bars",
        "M15 confirmation: Must follow completed H1 sweep",
        "Risk/reward: 1:2",
        "Historical diagnostics: V4",
        "Automatic technical alerts: OFF",
        "Status: Experimental",
        "No automated orders are placed."
      ].join("\n"));
    }

    if (command === "/status") {
      return reply(env, chatId, [
        "🟢 TMS FX SENTINEL",
        "",
        "Bot: Online",
        `Engine: ${STRATEGY_VERSION}`,
        "Market data: Biquote API",
        "News monitoring: Available",
        "Economic calendar: Available",
        "Strategy: ICT / SMC-inspired",
        "Technical analysis: Experimental",
        "Historical backtesting: Available",
        "Automatic technical alerts: OFF",
        "Timezone: Nigeria (WAT)"
      ].join("\n"));
    }
  } catch (error) {
    console.error("Command error:", error.message);
    return reply(env, chatId, `⚠️ Command failed: ${error.message}`);
  }
}

// CLOUDFLARE WORKER

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("TMS FX SENTINEL is online.");
    }

    if (request.method === "GET" && url.pathname === "/setup") {
      const key = url.searchParams.get("key");

      if (!env.SETUP_KEY || key !== env.SETUP_KEY) {
        return new Response("Unauthorized", { status: 401 });
      }

      if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Missing Telegram configuration.", { status: 500 });
      }

      const response = await fetch(
        `${TELEGRAM}/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: `${url.origin}/webhook`,
            secret_token: env.TELEGRAM_WEBHOOK_SECRET,
            allowed_updates: ["message"]
          })
        }
      );

      return new Response(await response.text(), {
        headers: { "Content-Type": "application/json" }
      });
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      const secret = request.headers.get(
        "X-Telegram-Bot-Api-Secret-Token"
      );

      if (secret !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }

      let update;

      try {
        update = await request.json();
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }

      await handleCommand(env, update);
      return new Response("OK");
    }

    return new Response("Not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(env));
  }
};
