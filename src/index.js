
const SYMBOLS = [
  "XAUUSD", "EURUSD", "GBPUSD", "USDJPY",
  "USDCHF", "USDCAD", "AUDUSD", "NZDUSD"
];

const FOREX = SYMBOLS.filter(s => s !== "XAUUSD");

async function getQuotes(symbols) {
  const params = new URLSearchParams();
  for (const symbol of symbols) {
    params.append("symbols", symbol);
  }

  const response = await fetch(
    `https://biquote.io/api/latest?${params.toString()}`,
    { headers: { "Accept": "application/json" } }
  );

  if (!response.ok) {
    throw new Error(`Market API error: ${response.status}`);
  }

  return response.json();
}

function formatQuote(symbol, q) {
  if (!q || typeof q.mid !== "number") {
    return `${symbol}: Quote unavailable`;
  }

  const age = Number.isFinite(q.quoteAgeSeconds)
    ? q.quoteAgeSeconds
    : (Date.now() - Date.parse(q.timestamp)) / 1000;

  const decimals = symbol === "XAUUSD" ? 3 :
    symbol.endsWith("JPY") ? 3 : 5;

  if (
    q.stale === true ||
    !Number.isFinite(age) ||
    age > 300
  ) {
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
    `Daily change: ${Number(q.dayDiffPercent).toFixed(4)}%`,
    `Source: ${q.source || "Unknown"}`,
    `Quote time: ${q.timestamp}`,
    `Quote age: ${Math.round(age)} seconds`
  ].join("\n");
}

function buildMarketMessage(data, symbols) {
  return symbols.map(symbol =>
    formatQuote(symbol, data[symbol])
  ).join("\n\n");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("TMS FX SENTINEL is online.");
    }

    if (request.method === "GET" && url.pathname === "/setup") {
      if (
        !env.SETUP_KEY ||
        url.searchParams.get("key") !== env.SETUP_KEY
      ) {
        return new Response("Unauthorized", { status: 401 });
      }

      if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Missing Telegram configuration.", {
          status: 500
        });
      }

      const response = await fetch(
        `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: `${url.origin}/webhook`,
            secret_token: env.TELEGRAM_WEBHOOK_SECRET
          })
        }
      );

      return new Response(await response.text(), {
        status: response.status,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      if (
        !env.TELEGRAM_WEBHOOK_SECRET ||
        request.headers.get("X-Telegram-Bot-Api-Secret-Token") !==
          env.TELEGRAM_WEBHOOK_SECRET
      ) {
        return new Response("Unauthorized", { status: 401 });
      }

      let update;

      try {
        update = await request.json();
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }

      const message = update.message;

      if (!message?.chat?.id || !message.text) {
        return new Response("OK");
      }

      const chatId = message.chat.id;
      const command = message.text.trim().split(/\s+/)[0]
        .split("@")[0].toLowerCase();

      const replies = {
        "/start":
          "Welcome to TMS FX SENTINEL!\n\nYour Forex and Gold companion.\nSend /help to see commands.",

        "/help":
          "COMMANDS\n/market - All market quotes\n/gold - Gold quote\n/forex - Forex quotes\n/news - News status\n/calendar - Calendar status\n/signals - Signal status\n/status - Bot status",

        "/news":
          "News feed is not connected yet.",

        "/calendar":
          "Economic calendar is not connected yet.",

        "/signals":
          "No verified live trade signals yet. No blind entries.",

        "/status":
          "TMS FX SENTINEL: ONLINE\nTelegram connection: Active\nMarket quote feed: Connected\nNews engine: Pending\nCalendar engine: Pending\nSignal engine: Pending"
      };

      let reply = replies[command] ||
        "Command not recognised. Send /help.";

      try {
        if (command === "/market") {
          const data = await getQuotes(SYMBOLS);
          reply = "TMS FX SENTINEL — MARKET WATCH\n\n" +
            buildMarketMessage(data, SYMBOLS);
        }

        if (command === "/gold") {
          const data = await getQuotes(["XAUUSD"]);
          reply = "TMS FX SENTINEL — GOLD WATCH\n\n" +
            formatQuote("XAUUSD", data.XAUUSD);
        }

        if (command === "/forex") {
          const data = await getQuotes(FOREX);
          reply = "TMS FX SENTINEL — FOREX WATCHLIST\n\n" +
            buildMarketMessage(data, FOREX);
        }
      } catch (error) {
        reply =
          "Market data could not be retrieved right now.\nNo live quote or trade signal will be assumed.\nPlease try again shortly.";
      }

      const result = await fetch(
        `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text: reply
          })
        }
      );

      if (!result.ok) {
        return new Response("Telegram message failed", {
          status: 502
        });
      }

      return new Response("OK");
    }

    return new Response("Not found", { status: 404 });
  }
};
