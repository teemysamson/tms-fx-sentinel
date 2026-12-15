
const SYMBOLS = [
  "XAUUSD", "EURUSD", "GBPUSD", "USDJPY",
  "USDCHF", "USDCAD", "AUDUSD", "NZDUSD"
];

const FOREX = SYMBOLS.filter(s => s !== "XAUUSD");
const API = "https://biquote.io/api";
const TELEGRAM = "https://api.telegram.org";
const ZONE = "Africa/Lagos";

// --------------------------------------------------
// GENERAL HELPERS
// --------------------------------------------------

async function fetchJSON(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(12000)
  });

  if (!response.ok) {
    throw new Error(`API error: ${response.status}`);
  }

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

  if (!response.ok) {
    throw new Error(`Telegram send failed: ${response.status}`);
  }

  return response.json();
}

async function reply(env, chatId, message) {
  return sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, message);
}

function formatTime(value) {
  if (!value) return "Time unavailable";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "Time unavailable";
  }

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
  return symbol === "XAUUSD" ? 2 :
    symbol.includes("JPY") ? 3 : 5;
}

function compare(actual, forecast) {
  if (
    actual === null || actual === undefined ||
    forecast === null || forecast === undefined
  ) {
    return "Comparison unavailable";
  }

  const a = Number(actual);
  const f = Number(forecast);

  if (!Number.isFinite(a) || !Number.isFinite(f)) {
    return "Comparison unavailable";
  }

  if (a > f) return "Above forecast";
  if (a < f) return "Below forecast";

  return "In line with forecast";
}

// --------------------------------------------------
// USER STORAGE
// --------------------------------------------------

function hasKV(env) {
  return !!env.ALERTS;
}

async function getUser(env, chatId) {
  if (!hasKV(env)) return null;

  const value = await env.ALERTS.get(`user:${chatId}`);

  return value ? JSON.parse(value) : null;
}

async function saveUser(env, chatId, user) {
  if (!hasKV(env)) {
    throw new Error("ALERTS KV binding is unavailable.");
  }

  await env.ALERTS.put(
    `user:${chatId}`,
    JSON.stringify(user)
  );
}

async function listSubscribers(env) {
  if (!hasKV(env)) return [];

  const result = await env.ALERTS.list({
    prefix: "user:"
  });

  const subscribers = [];

  for (const key of result.keys || []) {
    const chatId = key.name.slice(5);
    const user = await getUser(env, chatId);

    if (user && user.notifications === true) {
      subscribers.push({ chatId, user });
    }
  }

  return subscribers;
}

function uniqueList(list, max = 300) {
  return [...new Set(list || [])].slice(-max);
}

// --------------------------------------------------
// MARKET QUOTES
// --------------------------------------------------

async function getQuotes(symbols = SYMBOLS) {
  const data = await fetchJSON(
    `${API}/latest?symbols=${symbols.join(",")}`
  );

  if (Array.isArray(data)) return data;
  if (Array.isArray(data.data)) return data.data;
  if (Array.isArray(data.quotes)) return data.quotes;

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
    `Daily change: ${
      Number.isFinite(change) ? change.toFixed(2) + "%" : "N/A"
    }`,
    `Market: ${q.marketState || "UNKNOWN"}`,
    `Source: ${q.source || "Unknown"}`,
    `Updated: ${formatTime(q.timestamp)}`
  ].join("\n");
}

async function marketMessage(symbols) {
  const quotes = await getQuotes(symbols);

  if (!quotes.length) {
    return "No market quotes are available right now.";
  }

  return quotes.map(quoteMessage).join("\n\n");
}

// --------------------------------------------------
// MARKET NEWS
// --------------------------------------------------

async function getNews() {
  const data = await fetchJSON(
    `${API}/news/market?language=en&country=US&maxResults=10`
  );

  if (Array.isArray(data)) return data;
  if (Array.isArray(data.articles)) return data.articles;
  if (Array.isArray(data.results)) return data.results;

  return [];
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

// --------------------------------------------------
// ECONOMIC CALENDAR
// --------------------------------------------------

async function getCalendar() {
  const data = await fetchJSON(
    `${API}/calendar/upcoming?importance=high&limit=20`
  );

  return Array.isArray(data) ? data :
    Array.isArray(data.events) ? data.events : [];
}

function eventKey(event) {
  return event.id || event.eventId || [
    event.name,
    event.countryCode,
    event.time
  ].join("|");
}

function calendarMessage(event) {
  const released =
    event.actual !== null &&
    event.actual !== undefined;

  return [
    released
      ? "📊 ECONOMIC DATA RELEASED"
      : "📅 HIGH-IMPACT ECONOMIC EVENT",
    "",
    `Event: ${event.name || "Unknown event"}`,
    `Currency/Country: ${
      event.currency || event.countryCode || "Unknown"
    }`,
    `Importance: ${event.importance || "High"}`,
    `Time: ${formatTime(event.time)}`,
    `Actual: ${event.actual ?? "Not released"}`,
    `Forecast: ${event.forecast ?? "Unavailable"}`,
    `Previous: ${event.previous ?? "Unavailable"}`,
    released
      ? `Result: ${compare(event.actual, event.forecast)}`
      : "",
    event.sourceUrl || ""
  ].filter(Boolean).join("\n");
}

// --------------------------------------------------
// NOTIFICATION ACTIVATION
// --------------------------------------------------

async function activateNotifications(env, chatId) {
  const user = await getUser(env, chatId) || {};

  const [news, events] = await Promise.all([
    getNews(),
    getCalendar()
  ]);

  user.notifications = true;
  user.newsSeen = uniqueList(news.map(newsKey));
  user.eventSeen = uniqueList(
    events
      .filter(e => e.actual !== null && e.actual !== undefined)
      .map(eventKey)
  );

  user.alertedEvents = [];
  user.releasedEvents = [];
  user.createdAt = user.createdAt ||
    new Date().toISOString();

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
    "Newly detected information will trigger alerts.",
    "",
    "Technical BUY/SELL notifications: OFF",
    "Use /stopnotify to switch OFF."
  ].join("\n");
}

// --------------------------------------------------
// AUTOMATIC NOTIFICATIONS
// --------------------------------------------------

async function notifyUser(env, chatId, message) {
  try {
    await reply(env, chatId, message);
  } catch (error) {
    console.error("Notification failed:", error.message);
  }
}

async function runScheduled(env) {
  if (!hasKV(env)) {
    console.error("ALERTS KV binding unavailable.");
    return;
  }

  const subscribers = await listSubscribers(env);

  if (!subscribers.length) return;

  let news = [];
  let events = [];

  try {
    [news, events] = await Promise.all([
      getNews(),
      getCalendar()
    ]);
  } catch (error) {
    console.error("Scheduled data fetch failed:", error.message);
    return;
  }

  const now = Date.now();

  for (const subscriber of subscribers) {
    const { chatId, user } = subscriber;

    user.newsSeen = user.newsSeen || [];
    user.eventSeen = user.eventSeen || [];
    user.alertedEvents = user.alertedEvents || [];
    user.releasedEvents = user.releasedEvents || [];

    // NEW NEWS
    for (const item of news) {
      const key = newsKey(item);

      if (!user.newsSeen.includes(key)) {
        await notifyUser(env, chatId, newsMessage(item));
        user.newsSeen.push(key);
      }
    }

    // ECONOMIC EVENTS
    for (const event of events) {
      const key = eventKey(event);
      const eventTime = new Date(event.time).getTime();

      if (!Number.isFinite(eventTime)) continue;

      const released =
        event.actual !== null &&
        event.actual !== undefined;

      if (
        !released &&
        eventTime >= now &&
        eventTime - now <= 30 * 60 * 1000 &&
        !user.alertedEvents.includes(key)
      ) {
        await notifyUser(env, chatId, calendarMessage(event));
        user.alertedEvents.push(key);
      }

      if (
        released &&
        !user.releasedEvents.includes(key)
      ) {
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

// --------------------------------------------------
// TECHNICAL ANALYSIS — ICT / SMC ENGINE
// --------------------------------------------------

function ema(values, period) {
  if (values.length < period) return null;

  const k = 2 / (period + 1);

  let result = values
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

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
    const previous = bars[i - 1];

    ranges.push(Math.max(
      b.high - b.low,
      Math.abs(b.high - previous.close),
      Math.abs(b.low - previous.close)
    ));
  }

  return ranges.slice(-period)
    .reduce((a, b) => a + b, 0) / period;
}

async function getCandles(symbol, interval, limit = 150) {
  const data = await fetchJSON(
    `${API}/${symbol}/ohlc?interval=${interval}&limit=${limit}`
  );

  if (!data || !Array.isArray(data.bars)) {
    throw new Error(`No ${interval} candle data for ${symbol}`);
  }

  return data.bars
    .filter(b => b.isOpen !== true)
    .map(b => ({
      time: b.openTime,
      open: Number(b.open),
      high: Number(b.high),
      low: Number(b.low),
      close: Number(b.close)
    }))
    .filter(b =>
      [b.open, b.high, b.low, b.close].every(Number.isFinite)
    )
    .sort((a, b) =>
      new Date(a.time) - new Date(b.time)
    );
}

// SWING POINTS

function findSwings(bars, strength = 2) {
  const highs = [];
  const lows = [];

  for (
    let i = strength;
    i < bars.length - strength;
    i++
  ) {
    const current = bars[i];

    let isHigh = true;
    let isLow = true;

    for (let j = 1; j <= strength; j++) {
      if (
        current.high <= bars[i - j].high ||
        current.high <= bars[i + j].high
      ) isHigh = false;

      if (
        current.low >= bars[i - j].low ||
        current.low >= bars[i + j].low
      ) isLow = false;
    }

    if (isHigh) {
      highs.push({
        index: i,
        price: current.high
      });
    }

    if (isLow) {
      lows.push({
        index: i,
        price: current.low
      });
    }
  }

  return { highs, lows };
}

// MARKET STRUCTURE

function getStructure(bars) {
  const swings = findSwings(bars);

  if (
    swings.highs.length < 2 ||
    swings.lows.length < 2
  ) {
    return { direction: "UNKNOWN" };
  }

  const previousHigh = swings.highs.at(-2).price;
  const latestHigh = swings.highs.at(-1).price;
  const previousLow = swings.lows.at(-2).price;
  const latestLow = swings.lows.at(-1).price;

  if (
    latestHigh > previousHigh &&
    latestLow > previousLow
  ) {
    return {
      direction: "BULLISH",
      high: latestHigh,
      low: latestLow
    };
  }

  if (
    latestHigh < previousHigh &&
    latestLow < previousLow
  ) {
    return {
      direction: "BEARISH",
      high: latestHigh,
      low: latestLow
    };
  }

  return {
    direction: "RANGE",
    high: latestHigh,
    low: latestLow
  };
}

// LIQUIDITY SWEEP

function detectLiquiditySweep(bars) {
  if (bars.length < 20) return null;

  const start = Math.max(10, bars.length - 5);

  for (let i = bars.length - 1; i >= start; i--) {
    const previousBars = bars.slice(0, i);
    const swings = findSwings(previousBars);

    const candle = bars[i];

    const recentHighs = swings.highs.slice(-5);
    const recentLows = swings.lows.slice(-5);

    const sweptHigh = recentHighs
      .filter(s =>
        candle.high > s.price &&
        candle.close < s.price
      )
      .at(-1);

    const sweptLow = recentLows
      .filter(s =>
        candle.low < s.price &&
        candle.close > s.price
      )
      .at(-1);

    if (sweptLow) {
      return {
        direction: "BULLISH",
        level: sweptLow.price,
        extreme: candle.low,
        index: i
      };
    }

    if (sweptHigh) {
      return {
        direction: "BEARISH",
        level: sweptHigh.price,
        extreme: candle.high,
        index: i
      };
    }
  }

  return null;
}

// DISPLACEMENT

function hasDisplacement(bars, side) {
  if (bars.length < 22) return false;

  const recent = bars.at(-1);
  const previous = bars.slice(-21, -1);

  const averageBody = previous.reduce(
    (sum, b) => sum + Math.abs(b.close - b.open),
    0
  ) / previous.length;

  const body = Math.abs(recent.close - recent.open);

  if (!averageBody || body < averageBody * 1.2) {
    return false;
  }

  return side === "BUY"
    ? recent.close > recent.open
    : recent.close < recent.open;
}

// FAIR VALUE GAP RETEST

function detectFVG(bars, side) {
  if (bars.length < 10) return null;

  const lastIndex = bars.length - 1;
  const last = bars[lastIndex];
  const start = Math.max(2, lastIndex - 25);

  for (let i = lastIndex - 2; i >= start; i--) {
    const first = bars[i - 2];
    const middle = bars[i - 1];
    const third = bars[i];

    // The middle candle must show directional displacement.
    if (side === "BUY") {
      const gapLow = first.high;
      const gapHigh = third.low;

      if (
        gapHigh <= gapLow ||
        middle.close <= middle.open
      ) continue;

      // Ignore a gap that has already been closed through.
      const later = bars.slice(i + 1, lastIndex);

      if (later.some(b => b.low <= gapLow)) continue;

      // Latest closed candle must retest the gap.
      if (
        last.low <= gapHigh &&
        last.close > gapHigh &&
        last.close > last.open
      ) {
        return {
          low: gapLow,
          high: gapHigh
        };
      }
    }

    if (side === "SELL") {
      const gapLow = third.high;
      const gapHigh = first.low;

      if (
        gapHigh <= gapLow ||
        middle.close >= middle.open
      ) continue;

      const later = bars.slice(i + 1, lastIndex);

      if (later.some(b => b.high >= gapHigh)) continue;

      if (
        last.high >= gapLow &&
        last.close < gapLow &&
        last.close < last.open
      ) {
        return {
          low: gapLow,
          high: gapHigh
        };
      }
    }
  }

  return null;
}

// H4 DIRECTION

function getTrend(bars) {
  const closes = bars.map(b => b.close);

  const currentEMA = ema(closes, 100);
  const olderEMA = ema(closes.slice(0, -10), 100);

  if (currentEMA === null || olderEMA === null) {
    return "UNKNOWN";
  }

  const last = bars.at(-1);

  if (
    last.close > currentEMA &&
    currentEMA > olderEMA
  ) {
    return "BULLISH";
  }

  if (
    last.close < currentEMA &&
    currentEMA < olderEMA
  ) {
    return "BEARISH";
  }

  return "NEUTRAL";
}

// --------------------------------------------------
// COMPLETE MARKET ANALYSIS
// --------------------------------------------------

async function analyzeMarket(symbol) {
  if (!SYMBOLS.includes(symbol)) {
    return "Unsupported symbol. Use /market to see supported instruments.";
  }

  try {
    const [h4, h1, m15] = await Promise.all([
      getCandles(symbol, "4h", 150),
      getCandles(symbol, "1h", 150),
      getCandles(symbol, "15m", 150)
    ]);

    if (
      h4.length < 110 ||
      h1.length < 40 ||
      m15.length < 40
    ) {
      return [
        `⚠️ TMS SENTINEL — ${symbol}`,
        "",
        "DECISION: WAIT",
        "Insufficient closed-candle history."
      ].join("\n");
    }

    const trend = getTrend(h4);
    const structure = getStructure(h1);
    const sweep = detectLiquiditySweep(h1);
    const volatility = atr(m15, 14);
    const lastM15 = m15.at(-1);

    if (!volatility || volatility <= 0) {
      return `${symbol}: WAIT — volatility data unavailable.`;
    }

    let side = "WAIT";

    if (
      trend === "BULLISH" &&
      structure.direction === "BULLISH" &&
      sweep?.direction === "BULLISH"
    ) {
      side = "BUY";
    }

    if (
      trend === "BEARISH" &&
      structure.direction === "BEARISH" &&
      sweep?.direction === "BEARISH"
    ) {
      side = "SELL";
    }

    const digits = digitsFor(symbol);

    if (side === "WAIT") {
      return [
        `📊 TMS FX SENTINEL — ${symbol}`,
        "",
        `H4 trend: ${trend}`,
        `H1 structure: ${structure.direction}`,
        `H1 liquidity sweep: ${sweep?.direction || "Not detected"}`,
        "",
        "⏸️ DECISION: WAIT",
        "Higher-timeframe and liquidity conditions are not aligned.",
        "",
        "No trade setup generated."
      ].join("\n");
    }

    const displacement = hasDisplacement(m15, side);
    const fvg = displacement ? detectFVG(m15, side) : null;

    if (!displacement || !fvg) {
      return [
        `📊 TMS FX SENTINEL — ${symbol}`,
        "",
        `H4 trend: ${trend}`,
        `H1 structure: ${structure.direction}`,
        `H1 liquidity sweep: ${sweep.direction}`,
        `M15 displacement: ${displacement ? "Detected" : "Not detected"}`,
        `M15 FVG retest: ${fvg ? "Detected" : "Not detected"}`,
        "",
        "⏸️ DECISION: WAIT",
        "M15 entry confirmation is incomplete."
      ].join("\n");
    }

    const entry = lastM15.close;
    const recent = m15.slice(-6);

    const recentLow = Math.min(
      ...recent.map(b => b.low)
    );

    const recentHigh = Math.max(
      ...recent.map(b => b.high)
    );

    let stop;

    if (side === "BUY") {
      stop = Math.min(
        recentLow,
        sweep.extreme,
        fvg.low
      ) - volatility * 0.15;
    } else {
      stop = Math.max(
        recentHigh,
        sweep.extreme,
        fvg.high
      ) + volatility * 0.15;
    }

    const risk = Math.abs(entry - stop);

    if (
      !Number.isFinite(risk) ||
      risk <= 0 ||
      risk > volatility * 5
    ) {
      return `${symbol}: WAIT — stop-loss calculation failed validation.`;
    }

    const target = side === "BUY"
      ? entry + risk * 2
      : entry - risk * 2;

    return [
      `📊 TMS FX SENTINEL — ${symbol}`,
      "",
      `⚠️ EXPERIMENTAL SETUP: ${side}`,
      "",
      `H4 trend: ${trend}`,
      `H1 structure: ${structure.direction}`,
      `H1 liquidity sweep: ${sweep.direction}`,
      "M15 displacement: Confirmed",
      "M15 FVG retest: Confirmed",
      "",
      `FVG zone: ${fvg.low.toFixed(digits)} - ${fvg.high.toFixed(digits)}`,
      "",
      `Entry reference: ${entry.toFixed(digits)}`,
      `Stop loss: ${stop.toFixed(digits)}`,
      `Take profit: ${target.toFixed(digits)}`,
      "Risk/reward: 1:2",
      "",
      "Confirmation is based on closed candles.",
      "Check current spread and economic news before considering a trade.",
      "This is an experimental strategy, not a validated trading system.",
      "No automatic orders are placed."
    ].join("\n");

  } catch (error) {
    console.error("Analysis error:", error.message);

    return [
      `⚠️ ${symbol}: Analysis unavailable.`,
      error.message
    ].join("\n");
  }
}

// --------------------------------------------------
// SCAN ALL EIGHT INSTRUMENTS
// --------------------------------------------------

async function scanAllMarkets() {
  const results = await Promise.all(
    SYMBOLS.map(symbol => analyzeMarket(symbol))
  );

  return [
    "📡 TMS FX SENTINEL — FULL MARKET SCAN",
    "",
    results.join("\n\n━━━━━━━━━━━━━━\n\n"),
    "",
    "All signals are experimental.",
    "WAIT means entry conditions were not fully confirmed."
  ].join("\n");
}

// --------------------------------------------------
// TELEGRAM COMMANDS
// --------------------------------------------------

async function handleCommand(env, update) {
  const message = update.message;

  if (!message || !message.text) return;

  const chatId = message.chat.id;
  const parts = message.text.trim().split(/\s+/);

  const command = parts[0]
    .split("@")[0]
    .toLowerCase();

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
        "Your Forex and Gold market assistant.",
        "",
        "/market — All market prices",
        "/gold — Gold price",
        "/forex — Forex prices",
        "/news — Latest market news",
        "/calendar — High-impact calendar",
        "/analyze XAUUSD — Analyse one instrument",
        "/scan — Analyse all eight instruments",
        "/signals — Signal engine status",
        "/autonotify — Activate news alerts",
        "/stopnotify — Stop alerts",
        "/notifystatus — Notification status",
        "/status — Bot status",
        "/help — All commands"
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
        "/signals",
        "/autonotify",
        "/stopnotify",
        "/notifystatus",
        "/status"
      ].join("\n"));
    }

    if (command === "/market") {
      return reply(env, chatId, await marketMessage(SYMBOLS));
    }

    if (command === "/gold") {
      return reply(env, chatId, await marketMessage(["XAUUSD"]));
    }

    if (command === "/forex") {
      return reply(env, chatId, await marketMessage(FOREX));
    }

    if (command === "/news") {
      const news = await getNews();

      if (!news.length) {
        return reply(env, chatId, "No market news available right now.");
      }

      return reply(
        env,
        chatId,
        news.slice(0, 5)
          .map(newsMessage)
          .join("\n\n──────────\n\n")
      );
    }

    if (command === "/calendar") {
      const events = await getCalendar();

      if (!events.length) {
        return reply(env, chatId, "No high-impact events returned right now.");
      }

      return reply(
        env,
        chatId,
        events.slice(0, 10)
          .map(calendarMessage)
          .join("\n\n──────────\n\n")
      );
    }

    if (command === "/analyze") {
      const symbol = argument || "XAUUSD";

      return reply(
        env,
        chatId,
        await analyzeMarket(symbol)
      );
    }

    if (command === "/scan") {
      return reply(
        env,
        chatId,
        await scanAllMarkets()
      );
    }

    if (command === "/autonotify") {
      return reply(
        env,
        chatId,
        await activateNotifications(env, chatId)
      );
    }

    if (command === "/stopnotify") {
      const user = await getUser(env, chatId) || {};

      user.notifications = false;

      await saveUser(env, chatId, user);

      return reply(
        env,
        chatId,
        "🔕 AUTOMATIC NOTIFICATIONS STOPPED.\nUse /autonotify to activate them again."
      );
    }

    if (command === "/notifystatus") {
      const user = await getUser(env, chatId);

      return reply(env, chatId, [
        `Automatic notifications: ${
          user?.notifications ? "ON 🟢" : "OFF 🔴"
        }`,
        "News/calendar checks: Every 5 minutes",
        "Automatic technical signals: OFF"
      ].join("\n"));
    }

    if (command === "/signals") {
      return reply(env, chatId, [
        "📊 TMS SENTINEL STRATEGY ENGINE",
        "",
        "Strategy: ICT / SMC-inspired confluence",
        "H4: Trend filter",
        "H1: Structure and liquidity sweep",
        "M15: Displacement and FVG retest",
        "Risk/reward target: 1:2",
        "",
        "Automatic technical alerts: OFF",
        "Status: Experimental",
        "",
        "Use /analyze XAUUSD for one instrument.",
        "Use /scan for all eight instruments.",
        "",
        "No automated orders are placed."
      ].join("\n"));
    }

    if (command === "/status") {
      return reply(env, chatId, [
        "🟢 TMS FX SENTINEL",
        "",
        "Bot: Online",
        "Market data: Biquote API",
        "News monitoring: Available",
        "Economic calendar: Available",
        "Strategy: ICT / SMC-inspired",
        "Technical analysis: Experimental",
        "Automatic technical alerts: OFF",
        "Timezone: Nigeria (WAT)"
      ].join("\n"));
    }

  } catch (error) {
    console.error("Command error:", error.message);

    return reply(
      env,
      chatId,
      "⚠️ The command could not be completed. Please try again shortly."
    );
  }
}

// --------------------------------------------------
// CLOUDFLARE WORKER
// --------------------------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("TMS FX SENTINEL is online.", {
        headers: {
          "Content-Type": "text/plain"
        }
      });
    }

    // TELEGRAM WEBHOOK SETUP

    if (request.method === "GET" && url.pathname === "/setup") {
      const key = url.searchParams.get("key");

      if (!env.SETUP_KEY || key !== env.SETUP_KEY) {
        return new Response("Unauthorized", {
          status: 401
        });
      }

      if (
        !env.TELEGRAM_BOT_TOKEN ||
        !env.TELEGRAM_WEBHOOK_SECRET
      ) {
        return new Response("Missing Telegram configuration.", {
          status: 500
        });
      }

      const webhookURL = `${url.origin}/webhook`;

      const response = await fetch(
        `${TELEGRAM}/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            url: webhookURL,
            secret_token: env.TELEGRAM_WEBHOOK_SECRET,
            allowed_updates: ["message"]
          })
        }
      );

      return new Response(await response.text(), {
        headers: {
          "Content-Type": "application/json"
        }
      });
    }

    // TELEGRAM WEBHOOK

    if (request.method === "POST" && url.pathname === "/webhook") {
      const secret = request.headers.get(
        "X-Telegram-Bot-Api-Secret-Token"
      );

      if (secret !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", {
          status: 401
        });
      }

      let update;

      try {
        update = await request.json();
      } catch {
        return new Response("Invalid JSON", {
          status: 400
        });
      }

      await handleCommand(env, update);

      return new Response("OK");
    }

    return new Response("Not found", {
      status: 404
    });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(env));
  }
};
