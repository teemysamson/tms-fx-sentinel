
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

      const webhookUrl = `${url.origin}/webhook`;

      const response = await fetch(
        `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: webhookUrl,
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
        "/start": "Welcome to TMS FX SENTINEL!\n\nYour Forex and Gold companion.\nSend /help to see commands.",

        "/help": "COMMANDS\n/market - Market overview\n/gold - Gold analysis\n/forex - FX pairs\n/news - News status\n/calendar - Calendar status\n/signals - Signal status\n/status - Bot status",

        "/market": "Market overview requested. Live market data is not connected yet.",

        "/gold": "XAUUSD selected. Current decision: WAIT. Live prices are not connected yet.",

        "/forex": "FX WATCHLIST\nEURUSD\nGBPUSD\nUSDJPY\nUSDCHF\nUSDCAD\nAUDUSD\nNZDUSD",

        "/news": "News feed is not connected yet.",

        "/calendar": "Economic calendar is not connected yet.",

        "/signals": "No verified live trade signals yet. No blind entries.",

        "/status": "TMS FX SENTINEL: ONLINE\nTelegram connection: Active\nLive market engine: Pending"
      };

      const reply = replies[command] ||
        "Command not recognised. Send /help.";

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
