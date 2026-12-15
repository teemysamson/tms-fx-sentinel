
const SYMBOLS = [
  "XAUUSD", "EURUSD", "GBPUSD", "USDJPY",
  "USDCHF", "USDCAD", "AUDUSD", "NZDUSD"
];

const FOREX = SYMBOLS.filter(s => s !== "XAUUSD");
const API = "https://biquote.io/api";
const TELEGRAM = "https://api.telegram.org";

async function fetchJSON(url) {
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(12000)
  });

  if (!response.ok) {
    throw new Error(`API error ${response.status}`);
  }

  return response.json();
}

function getAge(q) {
  if (Number.isFinite(q.quoteAgeSeconds)) {
    return q.quoteAgeSeconds;
  }
  const time = Date.parse(q.timestamp);
  return Number.isFinite(time)
    ? (Date.now() - time) / 1000
    : Infinity;
}

function formatQuote(symbol, q) {
  if (!q || typeof q.mid !== "number") {
    return `${symbol}: Quote unavailable`;
  }

  const age = getAge(q);
  const decimals = symbol === "XAUUSD" ? 3 :
    symbol.endsWith("JPY") ? 3 : 5;

  if (q.stale === true || !Number.isFinite(age) || age > 300) {
    return `${symbol}: STALE PRICE — no live quote`;
  }

  const status = q.marketState === "open"
    ? "OPEN"
    : "CLOSED — last known quote";

  return [
    `${symbol} — ${status}`,
    `Mid: ${q.mid.toFixed(decimals)}`,
    `Bid: ${q.bid} | Ask: ${q.ask}`,
    `Tick direction: ${q.direction || "UNKNOWN"}`,
    `Daily change: ${
      Number.isFinite(q.dayDiffPercent)
        ? q.dayDiffPercent.toFixed(4) + "%"
        : "Unavailable"
    }`,
    `Source: ${q.source || "Unknown"}`,
    `Quote time: ${q.timestamp || "Unknown"}`,
    `Quote age: ${Math.round(age)} seconds`
  ].join("\n");
}

async function getQuotes(symbols) {
  const params = new URLSearchParams();

  for (const symbol of symbols) {
    params.append("symbols", symbol);
  }

  return fetchJSON(`${API}/latest?${params.toString()}`);
}

function buildMarketMessage(symbols, data, title) {
  const lines = [
    `TMS FX SENTINEL`,
    title,
    `Updated: ${new Date().toLocaleString("en-GB", {
      timeZone: "Africa/Lagos"
    })} WAT`,
    ""
  ];

  for (const symbol of symbols) {
    const quote = Array.isArray(data)
      ? data.find(q => q.symbol === symbol)
      : data[symbol];

    lines.push(formatQuote(symbol, quote), "");
  }

  lines.push("Data: Biquote indicative MT5 feed.");
  lines.push("Prices are not exchange-official.");
  return lines.join("\n");
}

function watTime(dateString, timeMode) {
  if (!dateString) return "Time unavailable";

  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return "Time unavailable";

  const day = date.toLocaleDateString("en-GB", {
    timeZone: "Africa/Lagos",
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric"
  });

  if (timeMode && timeMode !== "exact") {
    return `${day} (time not exact)`;
  }

  const time = date.toLocaleTimeString("en-GB", {
    timeZone: "Africa/Lagos",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });

  return `${day}, ${time} WAT`;
}

function displayNumber(value, event) {
  if (value === null || value === undefined || value === "") {
    return "Not available";
  }

  if (typeof value === "number") {
    return value.toLocaleString("en-US", {
      maximumFractionDigits: 4
    });
  }

  return String(value);
}

function compareActual(actual, forecast) {
  if (actual === null || actual === undefined) {
    return "Awaiting release";
  }

  if (forecast === null || forecast === undefined) {
    return "No forecast available";
  }

  const a = Number(actual);
  const f = Number(forecast);

  if (!Number.isFinite(a) || !Number.isFinite(f)) {
    return "Comparison unavailable";
  }

  if (a > f) return "Actual ABOVE forecast";
  if (a < f) return "Actual BELOW forecast";
  return "Actual MATCHED forecast";
}

async function getCalendar() {
  const url = `${API}/calendar/upcoming?importance=high&limit=20`;
  const result = await fetchJSON(url);

  if (!Array.isArray(result)) {
    throw new Error("Unexpected calendar response");
  }

  return result;
}

function buildCalendarMessage(events) {
  if (!events.length) {
    return "TMS FX SENTINEL\n\nNo upcoming high-impact events returned by the calendar.";
  }

  const lines = [
    "TMS FX SENTINEL",
    "HIGH-IMPACT ECONOMIC CALENDAR",
    "All event times shown in Nigeria time (WAT).",
    ""
  ];

  for (const event of events.slice(0, 12)) {
    lines.push(
      `📅 ${event.name || "Unnamed event"}`,
      `Country: ${event.countryCode || "Unknown"}`,
      `Currency: ${event.currency || "Unknown"}`,
      `Importance: ${event.importance || "Unknown"}`,
      `Time: ${watTime(event.time, event.timeMode)}`,
      `Actual: ${displayNumber(event.actual, event)}`,
      `Forecast: ${displayNumber(event.forecast, event)}`,
      `Previous: ${displayNumber(event.previous, event)}`,
      `Result: ${compareActual(event.actual, event.forecast)}`,
      ""
    );
  }

  lines.push(
    "Reminder: Actual vs forecast is not automatically bullish or bearish.",
    "Consider the currency, expectations, revisions and wider market context.",
    "Source: Biquote economic calendar."
  );

  return lines.join("\n");
}

async function getNews() {
  const url =
    `${API}/news/market?language=en&country=US&maxResults=10`;

  const result = await fetchJSON(url);

  const articles = Array.isArray(result)
    ? result
    : result.articles || result.news || [];

  if (!Array.isArray(articles)) {
    throw new Error("Unexpected news response");
  }

  return articles;
}

function buildNewsMessage(articles) {
  if (!articles.length) {
    return "TMS FX SENTINEL\n\nNo news articles are currently available.";
  }

  const lines = [
    "TMS FX SENTINEL",
    "LATEST FINANCIAL & MARKET NEWS",
    `Updated: ${new Date().toLocaleString("en-GB", {
      timeZone: "Africa/Lagos"
    })} WAT`,
    ""
  ];

  for (const article of articles.slice(0, 6)) {
    const published = article.publishedDate
      ? watTime(article.publishedDate, "exact")
      : "Publication time unavailable";

    lines.push(
      `📰 ${article.title || "Untitled article"}`,
      `Publisher: ${article.publisher || "Unknown"}`,
      `Published: ${published}`
    );

    if (article.description) {
      const description = String(article.description);
      lines.push(
        description.length > 260
          ? description.slice(0, 257) + "..."
          : description
      );
    }

    if (article.url) {
      lines.push(`Read: ${article.url}`);
    }

    lines.push("");
  }

  lines.push(
    "Source: Biquote aggregated financial news.",
    "Headlines are not trade signals."
  );

  return lines.join("\n");
}

async function sendMessage(chatId, text, env) {
  const safeText = String(text).slice(0, 3900);

  const response = await fetch(
    `${TELEGRAM}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: safeText,
        disable_web_page_preview: true
      })
    }
  );

  if (!response.ok) {
    throw new Error(`Telegram send error: ${response.status}`);
  }

  return response.json();
}

async function reply(chatId, text, env) {
  try {
    await sendMessage(chatId, text, env);
  } catch (error) {
    console.error("Telegram reply failed:", error.message);
  }
}

async function handleCommand(message, env) {
  if (!message || !message.chat || !message.text) return;

  const chatId = message.chat.id;
  const parts = message.text.trim().split(/\s+/);
  const command = (parts[0] || "")
    .split("@")[0]
    .toLowerCase();

  try {
    switch (command) {
      case "/start":
        return reply(chatId, [
          "WELCOME TO TMS FX SENTINEL",
          "",
          "Your Forex and Gold market companion.",
          "",
          "AVAILABLE COMMANDS",
          "/market - All 8 market quotes",
          "/gold - Gold quote",
          "/forex - Forex quotes",
          "/news - Latest financial news",
          "/calendar - Upcoming high-impact events",
          "/signals - Signal status",
          "/status - System status",
          "/help - Command guide",
          "",
          "Always verify market conditions before trading."
        ].join("\n"), env);

      case "/help":
        return reply(chatId, [
          "TMS FX SENTINEL — HELP",
          "",
          "/market — View all market quotes",
          "/gold — View XAUUSD",
          "/forex — View the 7 Forex pairs",
          "/news — Latest financial news",
          "/calendar — High-impact economic calendar",
          "/signals — Verified signal status",
          "/status — Bot system status",
          "",
          "Market data is indicative and may be delayed.",
          "News headlines are not trading instructions."
        ].join("\n"), env);

      case "/market": {
        const data = await getQuotes(SYMBOLS);
        return reply(
          chatId,
          buildMarketMessage(SYMBOLS, data, "FULL MARKET WATCH"),
          env
        );
      }

      case "/gold": {
        const data = await getQuotes(["XAUUSD"]);
        return reply(
          chatId,
          buildMarketMessage(["XAUUSD"], data, "GOLD MARKET"),
          env
        );
      }

      case "/forex": {
        const data = await getQuotes(FOREX);
        return reply(
          chatId,
          buildMarketMessage(FOREX, data, "FOREX MARKET"),
          env
        );
      }

      case "/news": {
        const articles = await getNews();
        return reply(chatId, buildNewsMessage(articles), env);
      }

      case "/calendar": {
        const events = await getCalendar();
        return reply(chatId, buildCalendarMessage(events), env);
      }

      case "/signals":
        return reply(chatId, [
          "TMS FX SENTINEL — SIGNAL ENGINE",
          "",
          "Status: WAIT",
          "",
          "No verified live trade signals are currently being issued.",
          "A tick direction or daily percentage alone is not enough to confirm a trade.",
          "",
          "Technical and news confirmation must be completed before a setup can be published.",
          "No blind entries."
        ].join("\n"), env);

      case "/status":
        return reply(chatId, [
          "TMS FX SENTINEL — SYSTEM STATUS",
          "",
          "Telegram: ACTIVE",
          "Market quote feed: CONNECTED",
          "Financial news: CONNECTED",
          "Economic calendar: CONNECTED",
          "Technical signal engine: NOT YET VALIDATED",
          "",
          "Provider: Biquote",
          "Timezone: Africa/Lagos (WAT)"
        ].join("\n"), env);

      default:
        return reply(
          chatId,
          "Unknown command. Send /help to see available commands.",
          env
        );
    }
  } catch (error) {
    console.error("Command error:", command, error.message);

    return reply(
      chatId,
      `Sorry, ${command} could not be completed right now.\nPlease try again shortly.\n\nError: ${error.message}`,
      env
    );
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/" && request.method === "GET") {
      return new Response(
        "TMS FX SENTINEL is online.",
        { status: 200 }
      );
    }

    if (url.pathname === "/setup" && request.method === "GET") {
      const key = url.searchParams.get("key");

      if (!env.SETUP_KEY || key !== env.SETUP_KEY) {
        return new Response("Unauthorized", { status: 401 });
      }

      const webhookURL = `${url.origin}/webhook`;

      const response = await fetch(
        `${TELEGRAM}/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: webhookURL,
            secret_token: env.TELEGRAM_WEBHOOK_SECRET,
            allowed_updates: ["message"]
          })
        }
      );

      const result = await response.text();

      return new Response(result, {
        status: response.ok ? 200 : 502,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      const suppliedSecret =
        request.headers.get("X-Telegram-Bot-Api-Secret-Token");

      if (
        !env.TELEGRAM_WEBHOOK_SECRET ||
        suppliedSecret !== env.TELEGRAM_WEBHOOK_SECRET
      ) {
        return new Response("Unauthorized", { status: 401 });
      }

      let update;

      try {
        update = await request.json();
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }

      if (update.message) {
        await handleCommand(update.message, env);
      }

      return new Response("OK", { status: 200 });
    }

    return new Response("Not found", { status: 404 });
  }
};
