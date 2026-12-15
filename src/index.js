
const SYMBOLS = [
  "XAUUSD", "EURUSD", "GBPUSD", "USDJPY",
  "USDCHF", "USDCAD", "AUDUSD", "NZDUSD"
];

const FOREX = SYMBOLS.filter(s => s !== "XAUUSD");
const API = "https://biquote.io/api";
const TELEGRAM = "https://api.telegram.org";
const STORE = "ALERTS";

const MAX_SEEN = 100;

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
    "TMS FX SENTINEL",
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

  if (Number.isNaN(date.getTime())) {
    return "Time unavailable";
  }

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

function displayNumber(value) {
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
  const result = await fetchJSON(
    `${API}/calendar/upcoming?importance=high&limit=20`
  );

  if (!Array.isArray(result)) {
    throw new Error("Unexpected calendar response");
  }

  return result;
}

function buildCalendarMessage(events) {
  if (!events.length) {
    return "TMS FX SENTINEL\n\nNo upcoming high-impact events returned.";
  }

  const lines = [
    "TMS FX SENTINEL",
    "HIGH-IMPACT ECONOMIC CALENDAR",
    "Times shown in Nigeria time (WAT).",
    ""
  ];

  for (const event of events.slice(0, 12)) {
    lines.push(
      `📅 ${event.name || "Unnamed event"}`,
      `Country: ${event.countryCode || "Unknown"}`,
      `Currency: ${event.currency || "Unknown"}`,
      `Importance: ${event.importance || "Unknown"}`,
      `Time: ${watTime(event.time, event.timeMode)}`,
      `Actual: ${displayNumber(event.actual)}`,
      `Forecast: ${displayNumber(event.forecast)}`,
      `Previous: ${displayNumber(event.previous)}`,
      `Result: ${compareActual(event.actual, event.forecast)}`,
      ""
    );
  }

  lines.push(
    "Actual vs forecast is not automatically bullish or bearish.",
    "Source: Biquote economic calendar."
  );

  return lines.join("\n");
}

async function getNews() {
  const result = await fetchJSON(
    `${API}/news/market?language=en&country=US&maxResults=10`
  );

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
    lines.push(
      `📰 ${article.title || "Untitled article"}`,
      `Publisher: ${article.publisher || "Unknown"}`,
      `Published: ${article.publishedDate
        ? watTime(article.publishedDate, "exact")
        : "Unknown"}`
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

  lines.push("Headlines are not trading instructions.");

  return lines.join("\n");
}

async function sendMessage(chatId, text, env) {
  const response = await fetch(
    `${TELEGRAM}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: String(text).slice(0, 3900),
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

async function getUser(chatId, env) {
  const raw = await env[STORE].get(`user:${chatId}`);

  return raw ? JSON.parse(raw) : null;
}

async function saveUser(user, env) {
  await env[STORE].put(
    `user:${user.chatId}`,
    JSON.stringify(user)
  );
}

function articleKey(article) {
  return String(
    article.url ||
    `${article.title || ""}|${article.publishedDate || ""}`
  ).slice(0, 500);
}

function eventKey(event) {
  return String(
    event.id ||
    event.eventId ||
    `${event.name}|${event.countryCode}|${event.time}`
  );
}

function trimSeen(list) {
  return [...new Set(list)].slice(-MAX_SEEN);
}

async function activateAlerts(chatId, env) {
  let user = await getUser(chatId, env);

  if (!user) {
    user = {
      chatId,
      enabled: false,
      newsSeen: [],
      releaseSeen: [],
      upcomingSeen: []
    };
  }

  // Establish a baseline so old headlines are not sent
  // as if they were breaking news.
  const [news, calendar] = await Promise.all([
    getNews(),
    getCalendar()
  ]);

  user.newsSeen = trimSeen(news.map(articleKey));

  user.releaseSeen = trimSeen(
    calendar
      .filter(event => event.actual !== null &&
        event.actual !== undefined)
      .map(event => eventKey(event))
  );

  user.upcomingSeen = user.upcomingSeen || [];
  user.enabled = true;

  await saveUser(user, env);

  return user;
}

async function scheduledAlerts(env) {
  if (!env[STORE]) {
    console.error("ALERTS KV binding missing.");
    return;
  }

  const users = await env[STORE].list({
    prefix: "user:",
    limit: 1000
  });

  const subscribers = [];

  for (const key of users.keys) {
    try {
      const user = await getUser(key.name.slice(5), env);

      if (user && user.enabled) {
        subscribers.push(user);
      }
    } catch (error) {
      console.error("User record error:", error.message);
    }
  }

  if (!subscribers.length) return;

  let news = [];
  let calendar = [];

  try {
    news = await getNews();
  } catch (error) {
    console.error("Automatic news check failed:", error.message);
  }

  try {
    calendar = await getCalendar();
  } catch (error) {
    console.error("Automatic calendar check failed:", error.message);
  }

  const now = Date.now();

  for (const user of subscribers) {
    try {
      user.newsSeen = user.newsSeen || [];
      user.releaseSeen = user.releaseSeen || [];
      user.upcomingSeen = user.upcomingSeen || [];

      // Send newly detected news, not old headlines.
      const freshNews = news.filter(article =>
        !user.newsSeen.includes(articleKey(article))
      );

      for (const article of freshNews.slice(0, 3)) {
        await sendMessage(
          user.chatId,
          buildNewsMessage([article]),
          env
        );

        user.newsSeen.push(articleKey(article));
      }

      // Upcoming high-impact events: alert once,
      // within 30 minutes of an exact scheduled time.
      for (const event of calendar) {
        const key = eventKey(event);
        const eventTime = Date.parse(event.time);

        if (
          event.timeMode === "exact" &&
          Number.isFinite(eventTime) &&
          eventTime >= now &&
          eventTime - now <= 30 * 60 * 1000 &&
          !user.upcomingSeen.includes(key)
        ) {
          await sendMessage(
            user.chatId,
            [
              "🔔 UPCOMING HIGH-IMPACT EVENT",
              "",
              event.name || "Economic event",
              `Currency: ${event.currency || "Unknown"}`,
              `Country: ${event.countryCode || "Unknown"}`,
              `Time: ${watTime(event.time, "exact")}`,
              `Forecast: ${displayNumber(event.forecast)}`,
              `Previous: ${displayNumber(event.previous)}`,
              "",
              "Prepare for possible volatility. This is not a trade signal."
            ].join("\n"),
            env
          );

          user.upcomingSeen.push(key);
        }

        // Alert when a previously unreleased event
        // first receives an actual result.
        if (
          event.actual !== null &&
          event.actual !== undefined &&
          !user.releaseSeen.includes(key)
        ) {
          await sendMessage(
            user.chatId,
            [
              "📊 ECONOMIC DATA RELEASED",
              "",
              event.name || "Economic event",
              `Currency: ${event.currency || "Unknown"}`,
              `Actual: ${displayNumber(event.actual)}`,
              `Forecast: ${displayNumber(event.forecast)}`,
              `Previous: ${displayNumber(event.previous)}`,
              `Comparison: ${compareActual(event.actual, event.forecast)}`,
              "",
              "A data surprise alone does not confirm a BUY or SELL."
            ].join("\n"),
            env
          );

          user.releaseSeen.push(key);
        }
      }

      user.newsSeen = trimSeen(user.newsSeen);
      user.releaseSeen = trimSeen(user.releaseSeen);
      user.upcomingSeen = trimSeen(user.upcomingSeen);

      await saveUser(user, env);
    } catch (error) {
      console.error(
        "Automatic alert error:",
        user.chatId,
        error.message
      );
    }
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
    // Register private chats for notifications.
    if (message.chat.type === "private") {
      let user = await getUser(chatId, env);

      if (!user) {
        user = {
          chatId,
          enabled: false,
          newsSeen: [],
          releaseSeen: [],
          upcomingSeen: []
        };

        await saveUser(user, env);
      }
    }

    switch (command) {
      case "/start":
        return reply(chatId, [
          "WELCOME TO TMS FX SENTINEL",
          "",
          "Your Forex and Gold market companion.",
          "",
          "COMMANDS",
          "/market - All market quotes",
          "/gold - Gold quote",
          "/forex - Forex quotes",
          "/news - Latest financial news",
          "/calendar - High-impact events",
          "/signals - Signal status",
          "/autonotify - Activate automatic alerts",
          "/stopnotify - Stop automatic alerts",
          "/notifystatus - Check alert status",
          "/status - System status",
          "/help - Command guide",
          "",
          "Use /autonotify to activate private alerts."
        ].join("\n"), env);

      case "/help":
        return reply(chatId, [
          "TMS FX SENTINEL — HELP",
          "",
          "/market — All market quotes",
          "/gold — XAUUSD",
          "/forex — Seven Forex pairs",
          "/news — Latest financial news",
          "/calendar — Economic calendar",
          "/signals — Signal status",
          "/autonotify — Start automatic alerts",
          "/stopnotify — Stop automatic alerts",
          "/notifystatus — Alert settings",
          "/status — System status"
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

      case "/autonotify": {
        if (message.chat.type !== "private") {
          return reply(
            chatId,
            "Please activate automatic alerts in your private bot chat.",
            env
          );
        }

        const user = await activateAlerts(chatId, env);

        return reply(chatId, [
          "🔔 TMS FX SENTINEL AUTO NOTIFY",
          "",
          "Status: ACTIVATED",
          "",
          "You will receive:",
          "• Newly detected financial news",
          "• Upcoming high-impact events",
          "• Newly released economic data",
          "",
          "Monitoring runs every 5 minutes.",
          "No message is sent when there is nothing new.",
          "",
          "BUY/SELL technical alerts are not yet enabled.",
          "Use /stopnotify to deactivate."
        ].join("\n"), env);
      }

      case "/stopnotify": {
        const user = await getUser(chatId, env);

        if (!user) {
          return reply(chatId, "No alert subscription found.", env);
        }

        user.enabled = false;
        await saveUser(user, env);

        return reply(
          chatId,
          "🔕 Automatic notifications are now OFF.",
          env
        );
      }

      case "/notifystatus": {
        const user = await getUser(chatId, env);

        return reply(chatId, [
          "TMS FX SENTINEL — NOTIFICATION STATUS",
          "",
          `Automatic alerts: ${
            user && user.enabled ? "ON 🟢" : "OFF 🔴"
          }`,
          "News monitoring: Every 5 minutes",
          "Calendar monitoring: Every 5 minutes",
          "Private Telegram alerts: Available",
          "Technical BUY/SELL alerts: Not yet enabled"
        ].join("\n"), env);
      }

      case "/signals":
        return reply(chatId, [
          "TMS FX SENTINEL — SIGNAL ENGINE",
          "",
          "Status: WAIT",
          "",
          "No verified live trade signals are currently being issued.",
          "Technical candle confirmation is still being developed.",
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
          `Automatic alerts: ${
            (await getUser(chatId, env))?.enabled ? "ON" : "OFF"
          }`,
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
      `Sorry, ${command} could not be completed. Please try again shortly.`,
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
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(scheduledAlerts(env));
  }
};
