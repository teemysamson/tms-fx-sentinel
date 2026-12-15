
const SYMBOLS = [
  "XAUUSD", "EURUSD", "GBPUSD", "USDJPY",
  "USDCHF", "USDCAD", "AUDUSD", "NZDUSD"
];

const FOREX = SYMBOLS.filter(s => s !== "XAUUSD");
const API = "https://biquote.io/api";
const TELEGRAM = "https://api.telegram.org";
const ZONE = "Africa/Lagos";

async function fetchJSON(url) {
  const r = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(12000)
  });
  if (!r.ok) throw new Error(`Provider HTTP ${r.status}`);
  return r.json();
}

async function sendMessage(chatId, text, env) {
  const r = await fetch(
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

  const result = await r.json();
  if (!r.ok || !result.ok) {
    throw new Error(result.description || "Telegram delivery failed");
  }
  return result;
}

async function reply(chatId, text, env) {
  try {
    await sendMessage(chatId, text, env);
  } catch (e) {
    console.error("Reply error:", e.message);
  }
}

function hasKV(env) {
  return !!(env && env.ALERTS);
}

async function getUser(chatId, env) {
  if (!hasKV(env)) return null;
  const raw = await env.ALERTS.get(`user:${chatId}`);
  return raw ? JSON.parse(raw) : null;
}

async function saveUser(user, env) {
  if (!hasKV(env)) throw new Error("ALERTS KV binding unavailable");
  await env.ALERTS.put(
    `user:${user.chatId}`,
    JSON.stringify(user)
  );
}

function formatTime(value, mode) {
  if (!value) return "Unavailable";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "Unavailable";

  const day = d.toLocaleDateString("en-GB", {
    timeZone: ZONE,
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric"
  });

  if (mode && mode !== "exact") return `${day} (time not exact)`;

  return `${day}, ${d.toLocaleTimeString("en-GB", {
    timeZone: ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  })} WAT`;
}

function num(value) {
  if (value === null || value === undefined || value === "") {
    return "Not available";
  }
  return typeof value === "number"
    ? value.toLocaleString("en-US", { maximumFractionDigits: 5 })
    : String(value);
}

function compare(actual, forecast) {
  if (actual === null || actual === undefined) return "Awaiting release";
  if (forecast === null || forecast === undefined) return "No forecast";

  const a = Number(actual);
  const f = Number(forecast);

  if (!Number.isFinite(a) || !Number.isFinite(f)) {
    return "Comparison unavailable";
  }

  return a > f ? "Above forecast" :
    a < f ? "Below forecast" : "Matched forecast";
}

async function getQuotes(symbols) {
  const params = new URLSearchParams();
  symbols.forEach(s => params.append("symbols", s));
  return fetchJSON(`${API}/latest?${params.toString()}`);
}

function quoteMessage(symbols, data, title) {
  const lines = [
    "TMS FX SENTINEL",
    title,
    `Updated: ${new Date().toLocaleString("en-GB", {
      timeZone: ZONE
    })} WAT`,
    ""
  ];

  for (const symbol of symbols) {
    const q = Array.isArray(data)
      ? data.find(x => x.symbol === symbol)
      : data[symbol];

    if (!q || typeof q.mid !== "number") {
      lines.push(`${symbol}: Quote unavailable`, "");
      continue;
    }

    const age = Number.isFinite(q.quoteAgeSeconds)
      ? q.quoteAgeSeconds
      : (Date.now() - Date.parse(q.timestamp)) / 1000;

    if (q.stale === true || !Number.isFinite(age) || age > 300) {
      lines.push(`${symbol}: STALE QUOTE`, "");
      continue;
    }

    const decimals = symbol === "XAUUSD" ? 3 :
      symbol.endsWith("JPY") ? 3 : 5;

    lines.push(
      `${symbol} — ${q.marketState || "Unknown"}`,
      `Mid: ${q.mid.toFixed(decimals)}`,
      `Bid: ${num(q.bid)} | Ask: ${num(q.ask)}`,
      `Direction: ${q.direction || "Unknown"}`,
      `Daily change: ${num(q.dayDiffPercent)}%`,
      `Source: ${q.source || "Unknown"}`,
      `Quote age: ${Math.round(age)} seconds`,
      ""
    );
  }

  lines.push("Source: Biquote indicative market feed.");
  lines.push("Prices are not exchange-official.");
  return lines.join("\n");
}

async function getNews() {
  const data = await fetchJSON(
    `${API}/news/market?language=en&country=US&maxResults=10`
  );

  const list = Array.isArray(data)
    ? data
    : data.articles || data.news || [];

  if (!Array.isArray(list)) throw new Error("Invalid news response");
  return list;
}

async function getCalendar() {
  const data = await fetchJSON(
    `${API}/calendar/upcoming?importance=high&limit=20`
  );

  if (!Array.isArray(data)) throw new Error("Invalid calendar response");
  return data;
}

function newsKey(a) {
  return String(a.url || `${a.title}|${a.publishedDate || ""}`);
}

function eventKey(e) {
  return String(e.id || e.eventId ||
    `${e.name}|${e.countryCode}|${e.time}`);
}

function newsMessage(list) {
  if (!list.length) return "No market news currently available.";

  const lines = [
    "TMS FX SENTINEL — MARKET NEWS",
    ""
  ];

  for (const a of list.slice(0, 6)) {
    lines.push(
      `📰 ${a.title || "Untitled"}`,
      `Publisher: ${a.publisher || "Unknown"}`,
      `Published: ${formatTime(a.publishedDate, "exact")}`
    );
    if (a.description) {
      lines.push(String(a.description).slice(0, 250));
    }
    if (a.url) lines.push(`Read: ${a.url}`);
    lines.push("");
  }

  lines.push("News headlines are not trading instructions.");
  return lines.join("\n");
}

function calendarMessage(events) {
  if (!events.length) return "No high-impact events returned.";

  const lines = [
    "TMS FX SENTINEL — HIGH-IMPACT CALENDAR",
    "All times in Nigeria time (WAT).",
    ""
  ];

  for (const e of events.slice(0, 12)) {
    lines.push(
      `📅 ${e.name || "Unnamed event"}`,
      `Country: ${e.countryCode || "Unknown"}`,
      `Currency: ${e.currency || "Unknown"}`,
      `Time: ${formatTime(e.time, e.timeMode)}`,
      `Actual: ${num(e.actual)}`,
      `Forecast: ${num(e.forecast)}`,
      `Previous: ${num(e.previous)}`,
      `Result: ${compare(e.actual, e.forecast)}`,
      ""
    );
  }

  lines.push("A data surprise alone does not confirm market direction.");
  return lines.join("\n");
}

async function activateNotifications(chatId, env) {
  if (!hasKV(env)) throw new Error("ALERTS KV binding unavailable");

  // Read current data first to establish a baseline.
  const [news, events] = await Promise.all([
    getNews(),
    getCalendar()
  ]);

  const user = {
    chatId,
    enabled: true,
    newsSeen: news.map(newsKey).slice(0, 100),
    upcomingSeen: [],
    releaseSeen: events
      .filter(e => e.actual !== null && e.actual !== undefined)
      .map(eventKey).slice(0, 100)
  };

  await saveUser(user, env);
  return user;
}

async function listSubscribers(env) {
  const result = await env.ALERTS.list({
    prefix: "user:",
    limit: 1000
  });

  const users = [];

  for (const item of result.keys) {
    try {
      const raw = await env.ALERTS.get(item.name);
      if (!raw) continue;
      const user = JSON.parse(raw);
      if (user.enabled) users.push(user);
    } catch (e) {
      console.error("Subscriber record error:", e.message);
    }
  }

  return users;
}

async function notifyUser(user, message, env) {
  await sendMessage(user.chatId, message, env);
}

async function runScheduled(env) {
  if (!hasKV(env)) {
    console.error("Scheduled check: ALERTS binding missing");
    return;
  }

  const users = await listSubscribers(env);
  if (!users.length) return;

  let news = [];
  let events = [];

  try {
    news = await getNews();
  } catch (e) {
    console.error("News monitor:", e.message);
  }

  try {
    events = await getCalendar();
  } catch (e) {
    console.error("Calendar monitor:", e.message);
  }

  const now = Date.now();

  for (const user of users) {
    try {
      user.newsSeen = user.newsSeen || [];
      user.upcomingSeen = user.upcomingSeen || [];
      user.releaseSeen = user.releaseSeen || [];

      // New articles only.
      const fresh = news.filter(a =>
        !user.newsSeen.includes(newsKey(a))
      );

      for (const a of fresh.slice(0, 3)) {
        await notifyUser(user, newsMessage([a]), env);
        user.newsSeen.push(newsKey(a));
      }

      // Upcoming events and newly released results.
      for (const e of events) {
        const key = eventKey(e);
        const eventTime = Date.parse(e.time);

        if (
          e.timeMode === "exact" &&
          Number.isFinite(eventTime) &&
          eventTime >= now &&
          eventTime - now <= 30 * 60 * 1000 &&
          !user.upcomingSeen.includes(key)
        ) {
          await notifyUser(user, [
            "⚠️ UPCOMING HIGH-IMPACT EVENT",
            "",
            e.name || "Economic event",
            `Currency: ${e.currency || "Unknown"}`,
            `Time: ${formatTime(e.time, "exact")}`,
            `Forecast: ${num(e.forecast)}`,
            `Previous: ${num(e.previous)}`,
            "",
            "Prepare for possible volatility. Not a trade signal."
          ].join("\n"), env);

          user.upcomingSeen.push(key);
        }

        if (
          e.actual !== null &&
          e.actual !== undefined &&
          !user.releaseSeen.includes(key)
        ) {
          await notifyUser(user, [
            "📊 ECONOMIC DATA RELEASED",
            "",
            e.name || "Economic event",
            `Currency: ${e.currency || "Unknown"}`,
            `Actual: ${num(e.actual)}`,
            `Forecast: ${num(e.forecast)}`,
            `Previous: ${num(e.previous)}`,
            `Comparison: ${compare(e.actual, e.forecast)}`,
            "",
            "This result alone is not a BUY/SELL signal."
          ].join("\n"), env);

          user.releaseSeen.push(key);
        }
      }

      user.newsSeen = [...new Set(user.newsSeen)].slice(-100);
      user.upcomingSeen = [...new Set(user.upcomingSeen)].slice(-100);
      user.releaseSeen = [...new Set(user.releaseSeen)].slice(-100);

      await saveUser(user, env);
    } catch (e) {
      console.error("Scheduled user error:", e.message);
    }
  }
}

async function handleCommand(message, env) {
  if (!message?.chat || !message.text) return;

  const chatId = message.chat.id;
  const command = message.text.trim().split(/\s+/)[0]
    .split("@")[0].toLowerCase();

  // These basic commands deliberately do not depend on KV.
  if (command === "/start") {
    return reply(chatId, [
      "WELCOME TO TMS FX SENTINEL",
      "",
      "Your Forex and Gold market companion.",
      "",
      "/market - All 8 market quotes",
      "/gold - Gold market",
      "/forex - Forex pairs",
      "/news - Latest market news",
      "/calendar - High-impact events",
      "/signals - Signal status",
      "/autonotify - Activate automatic alerts",
      "/stopnotify - Stop automatic alerts",
      "/notifystatus - Check alert status",
      "/status - System status",
      "/help - Command guide",
      "",
      "Send /autonotify to activate private alerts."
    ].join("\n"), env);
  }

  if (command === "/help") {
    return reply(chatId, [
      "TMS FX SENTINEL — COMMAND GUIDE",
      "",
      "/market — All 8 instruments",
      "/gold — XAUUSD",
      "/forex — Forex pairs",
      "/news — Financial news",
      "/calendar — Economic events",
      "/signals — Signal status",
      "/autonotify — Activate notifications",
      "/stopnotify — Stop notifications",
      "/notifystatus — Notification status",
      "/status — System status"
    ].join("\n"), env);
  }

  try {
    switch (command) {
      case "/market":
        return reply(chatId,
          quoteMessage(SYMBOLS, await getQuotes(SYMBOLS), "FULL MARKET WATCH"),
          env);

      case "/gold":
        return reply(chatId,
          quoteMessage(["XAUUSD"], await getQuotes(["XAUUSD"]), "GOLD MARKET"),
          env);

      case "/forex":
        return reply(chatId,
          quoteMessage(FOREX, await getQuotes(FOREX), "FOREX MARKET"),
          env);

      case "/news":
        return reply(chatId, newsMessage(await getNews()), env);

      case "/calendar":
        return reply(chatId, calendarMessage(await getCalendar()), env);

      case "/autonotify": {
        if (message.chat.type !== "private") {
          return reply(chatId, "Activate notifications in a private chat with the bot.", env);
        }

        await activateNotifications(chatId, env);

        return reply(chatId, [
          "🔔 AUTOMATIC NOTIFICATIONS ACTIVATED",
          "",
          "News monitoring: ON",
          "High-impact calendar: ON",
          "Economic release alerts: ON",
          "Check interval: 5 minutes",
          "",
          "Existing news is used as the starting baseline.",
          "You will receive alerts for newly detected information.",
          "",
          "Technical BUY/SELL alerts are not ready yet.",
          "Use /stopnotify to switch OFF."
        ].join("\n"), env);
      }

      case "/stopnotify": {
        if (!hasKV(env)) {
          return reply(chatId, "Notification storage is unavailable. Please try later.", env);
        }

        const user = await getUser(chatId, env);
        if (!user) return reply(chatId, "No notification subscription found.", env);

        user.enabled = false;
        await saveUser(user, env);

        return reply(chatId, "🔕 Automatic notifications are now OFF.", env);
      }

      case "/notifystatus": {
        if (!hasKV(env)) {
          return reply(chatId, "Notification storage is unavailable.", env);
        }

        const user = await getUser(chatId, env);

        return reply(chatId,
          `Automatic notifications: ${user?.enabled ? "ON 🟢" : "OFF 🔴"}\n` +
          "News/calendar checks: Every 5 minutes\n" +
          "Technical BUY/SELL alerts: Not yet enabled",
          env);
      }

      case "/signals":
        return reply(chatId, [
          "TMS FX SENTINEL — SIGNAL ENGINE",
          "",
          "Status: WAIT",
          "Technical engine: NOT YET VALIDATED",
          "",
          "No verified live BUY/SELL signals are being issued."
        ].join("\n"), env);

      case "/status": {
        let notificationStatus = "UNAVAILABLE";

        if (hasKV(env)) {
          try {
            const user = await getUser(chatId, env);
            notificationStatus = user?.enabled ? "ON" : "OFF";
          } catch (e) {
            notificationStatus = "STORAGE ERROR";
          }
        }

        return reply(chatId, [
          "TMS FX SENTINEL — SYSTEM STATUS",
          "",
          "Telegram: ACTIVE",
          "Quote provider: Biquote",
          "News feed: AVAILABLE",
          "Economic calendar: AVAILABLE",
          `Notification storage: ${hasKV(env) ? "CONNECTED" : "MISSING"}`,
          `Automatic notifications: ${notificationStatus}`,
          "Technical signal engine: NOT YET VALIDATED",
          "Timezone: Africa/Lagos (WAT)"
        ].join("\n"), env);
      }

      default:
        return reply(chatId, "Unknown command. Send /help.", env);
    }
  } catch (e) {
    console.error(`Command ${command} failed:`, e.stack || e.message);
    return reply(chatId,
      `Sorry, ${command} failed. Please try again shortly.`,
      env);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/" && request.method === "GET") {
      return new Response("TMS FX SENTINEL is online.");
    }

    if (url.pathname === "/setup" && request.method === "GET") {
      const key = url.searchParams.get("key");

      if (!env.SETUP_KEY || key !== env.SETUP_KEY) {
        return new Response("Unauthorized", { status: 401 });
      }

      const r = await fetch(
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

      return new Response(await r.text(), {
        status: r.ok ? 200 : 502,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      const secret = request.headers.get(
        "X-Telegram-Bot-Api-Secret-Token"
      );

      if (
        !env.TELEGRAM_WEBHOOK_SECRET ||
        secret !== env.TELEGRAM_WEBHOOK_SECRET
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

      return new Response("OK");
    }

    return new Response("Not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(env));
  }
};
