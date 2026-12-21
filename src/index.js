import { handleHeadwayIngest } from "./headway.js";
import { buildRiskTargets } from "./risk-targets.js";
import { isBacktestJobActive, minimumKvExpirationTtl, rotatingSymbols } from "./backtest-runtime.js";
import { classifyMarketNews, filterMarketNews, newsInstrumentLabel } from "./market-news.js";

const SYMBOLS = ["XAUUSD", "EURUSD", "GBPUSD", "USDJPY", "USDCHF", "USDCAD", "AUDUSD", "NZDUSD"];
const FOREX = SYMBOLS.filter(s => s !== "XAUUSD");
const API = "https://biquote.io/api";
const TELEGRAM = "https://api.telegram.org";
const ZONE = "Africa/Lagos";
const STRATEGY_VERSION = "TMS_V1_COMPREHENSIVE_13";
const TIMEFRAME_MS = { "15m": 900000, "1h": 3600000, "4h": 14400000 };

const CONFIG = {
  requestTimeoutMs: 12000,
  maxCandles: 1000,
  sweepLookbackH1: 12,
  sweepSwingLookback: 10,
  maxSweepAgeH1: 12,
  displacementMultiplier: 1.2,
  fvgSearchBars: 30,
  maxRiskAtr: 5,
  stopAtrBuffer: 0.15,
  minStopPips: 20,
  maxStopPips: 50,
  minTP1Pips: 50,
  tp1RewardRisk: 1.5,
  tp1CloseFraction: 0.5,
  notificationLockSeconds: 240,
  updateDedupSeconds: 86400,
  scheduledLockSeconds: 240,
  maxTelegramLength: 3500,
  minimumH4: 110,
  minimumH1: 40,
  minimumM15: 45
};
 
// Backtests use our own rolling archive, not only the provider's short feed window.
// M15 is capped to ~31 days to keep each queued Worker job bounded.
const BACKTEST_HISTORY_LIMITS = { "4h": 300, "1h": 1000, "15m": 3000 };
const HISTORY_ARCHIVE_PREFIX = "history:v1:";


// --------------------------------------------------
// GENERAL HELPERS
// --------------------------------------------------

async function fetchJSON(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(CONFIG.requestTimeoutMs)
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`);
  const data = await response.json();
  if (data == null) throw new Error("Empty API response.");
  return data;
}

function asTimestamp(value) {
  if (value == null || value === "") return 0;
  if (typeof value === "number" ||
      (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim()))) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return n < 1e12 ? n * 1000 : n;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function candleTime(candle) {
  return asTimestamp(candle?.time ?? candle?.openTime ?? candle?.timestamp);
}

function formatTime(value) {
  const timestamp = asTimestamp(value);
  if (!timestamp) return "Time unavailable";
  return new Intl.DateTimeFormat("en-NG", {
    timeZone: ZONE, dateStyle: "medium", timeStyle: "short"
  }).format(new Date(timestamp)) + " WAT";
}

function num(value, digits = 5) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(digits) : "N/A";
}

function digitsFor(symbol) {
  return symbol === "XAUUSD" ? 2 : symbol.includes("JPY") ? 3 : 5;
}

function uniqueList(list, max = 300) {
  return [...new Set((Array.isArray(list) ? list : []).filter(Boolean))].slice(-max);
}

function errorText(error) {
  return String(error?.message || error || "Unknown error").slice(0, 500);
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { "Content-Type": "application/json" }
  });
}

function validOHLC(bar) {
  return [bar.open, bar.high, bar.low, bar.close].every(Number.isFinite) &&
    bar.open > 0 && bar.high >= bar.low &&
    bar.high >= Math.max(bar.open, bar.close) &&
    bar.low <= Math.min(bar.open, bar.close);
}

function countDataGaps(bars, timeframe, fromIndex = 0, toIndex = bars.length - 1) {
  const duration = TIMEFRAME_MS[timeframe];
  let gaps = 0;
  for (let i = Math.max(1, fromIndex + 1); i <= Math.min(toIndex, bars.length - 1); i++) {
    if (candleTime(bars[i]) - candleTime(bars[i - 1]) > duration * 1.5) gaps++;
  }
  return gaps;
}

function historyCoverage(bars, timeframe) {
  if (!bars.length) return { first: 0, last: 0, gaps: 0 };
  return {
    first: candleTime(bars[0]),
    last: candleTime(bars.at(-1)),
    gaps: countDataGaps(bars, timeframe)
  };
}

// Diagnostic classification only. Strategy gap guards remain deliberately strict.
function gapDiagnostics(bars, timeframe) {
  const duration = TIMEFRAME_MS[timeframe];
  const result = { total: 0, weekend: 0, nonWeekend: 0, largestMinutes: 0 };
  for (let i = 1; i < bars.length; i++) {
    const start = candleTime(bars[i - 1]);
    const end = candleTime(bars[i]);
    const delta = end - start;
    if (delta <= duration * 1.5) continue;
    result.total++;
    result.largestMinutes = Math.max(result.largestMinutes, Math.round(delta / 60000));
    let crossesWeekend = false;
    for (let day = Math.floor(start / 86400000) * 86400000;
         day <= end; day += 86400000) {
      const weekday = new Date(day).getUTCDay();
      if (weekday === 0 || weekday === 6) {
        crossesWeekend = true;
        break;
      }
    }
    if (crossesWeekend) result.weekend++;
    else result.nonWeekend++;
  }
  return result;
}

// --------------------------------------------------
// TELEGRAM
// --------------------------------------------------

async function telegramCall(token, method, body) {
  if (!token) throw new Error("Telegram bot token is not configured.");
  const response = await fetch(`${TELEGRAM}/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CONFIG.requestTimeoutMs)
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) {
    throw new Error(`Telegram ${method} failed: ${result?.description || response.status}`);
  }
  return result;
}

async function sendMessage(token, chatId, message) {
  return telegramCall(token, "sendMessage", {
    chat_id: chatId,
    text: String(message).slice(0, 4000),
    disable_web_page_preview: true
  });
}

async function reply(env, chatId, message) {
  return sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, message);
}

async function replyLong(env, chatId, message) {
  const value = String(message);
  const chunks = [];
  for (let i = 0; i < value.length; i += CONFIG.maxTelegramLength) {
    chunks.push(value.slice(i, i + CONFIG.maxTelegramLength));
  }
  for (const chunk of chunks) await reply(env, chatId, chunk);
}

async function sendPhoto(token, chatId, bytes, caption) {
  if (!token) throw new Error("Telegram bot token is not configured.");
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("photo", new Blob([bytes], { type: "image/png" }), "tms-smart-money-chart.png");
  if (caption) form.set("caption", String(caption).slice(0, 900));
  const response = await fetch(`${TELEGRAM}/bot${token}/sendPhoto`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(CONFIG.requestTimeoutMs)
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) {
    throw new Error(`Telegram sendPhoto failed: ${result?.description || response.status}`);
  }
  return result;
}

function smartMoneyChartConfig(symbol, candles, setup) {
  const offset = Math.max(0, candles.length - 60);
  const bars = candles.slice(-60);
  const digits = digitsFor(symbol);
  const annotations = {};
  const line = (id, price, color, label, dash = []) => {
    if (!Number.isFinite(price)) return;
    annotations[id] = {
      type: "line", yMin: price, yMax: price, borderColor: color,
      borderWidth: 2, borderDash: dash,
      label: {
        display: true, content: `${label} ${num(price, digits)}`,
        position: "end", backgroundColor: color, color: "#FFFFFF",
        font: { size: 10, weight: "bold" }, padding: 4
      }
    };
  };
  line("entry", setup.entry, "#E5B64B", "ENTRY");
  line("stop", setup.stop, "#E45B69", "STOP");
  line("tp1", setup.tp1, "#36B37E", "TP1");
  line("tp2", setup.tp2 || setup.target, "#20A879", "TP2");
  if (setup.sweep && Number.isFinite(setup.sweep.level)) {
    line("liquidity", setup.sweep.level, "#A78BFA", "LIQUIDITY", [5, 4]);
  }
  if (setup.structure?.type === "BOS" && Number.isFinite(setup.structure.level)) {
    line("bos", setup.structure.level, "#38BDF8", "H1 BOS", [3, 3]);
  }
  if (setup.fvg && Number.isFinite(setup.fvg.low) && Number.isFinite(setup.fvg.high) &&
      Number.isInteger(setup.fvg.displacementIndex) &&
      setup.fvg.displacementIndex >= offset &&
      setup.fvg.displacementIndex < candles.length) {
    // Do not stretch an old FVG across the visible chart when its origin
    // predates the 60-candle window. Only draw structures actually in view.
    const left = setup.fvg.displacementIndex - offset;
    annotations.fvg = {
      type: "box", xMin: left, xMax: bars.length - 1,
      yMin: setup.fvg.low, yMax: setup.fvg.high,
      backgroundColor: "rgba(59,130,246,0.13)",
      borderColor: "rgba(96,165,250,0.85)", borderWidth: 1,
      label: {
        display: true, content: "M15 FAIR VALUE GAP",
        position: "start", color: "#BFDBFE",
        backgroundColor: "rgba(30,64,175,0.75)", font: { size: 9 }
      }
    };
  }
  return {
    type: "candlestick",
    data: {
      datasets: [{
        label: `${symbol} M15`,
        data: bars.map((bar, i) => ({
          x: i, o: bar.open, h: bar.high, l: bar.low, c: bar.close
        })),
        color: {
          up: "#16A36A", down: "#E05260", unchanged: "#94A3B8"
        },
        borderColor: {
          up: "#16A36A", down: "#E05260", unchanged: "#94A3B8"
        },
        wickColor: { up: "#16A36A", down: "#E05260", unchanged: "#94A3B8" }
      }]
    },
    options: {
      responsive: false,
      plugins: {
        legend: { display: false },
        title: {
          display: true,
          text: `TMS FX SENTINEL  |  ${symbol} M15  |  ${setup.side}`,
          color: "#E8EDF4", font: { size: 17, weight: "bold" },
          padding: { top: 12, bottom: 18 }
        },
        subtitle: {
          display: true,
          text: "SMART MONEY STRUCTURE • LIQUIDITY • FVG",
          color: "#9CAFC2", font: { size: 10 }
        },
        annotation: { annotations }
      },
      scales: {
        x: {
          type: "linear",
          title: { display: true, text: "Completed M15 candles", color: "#9CAFC2" },
          ticks: { color: "#9CAFC2", maxTicksLimit: 8 },
          grid: { color: "rgba(148,163,184,0.10)" }
        },
        y: {
          position: "right",
          ticks: { color: "#CBD5E1", callback: undefined },
          grid: { color: "rgba(148,163,184,0.13)" }
        }
      }
    }
  };
}

async function renderSmartMoneyChart(symbol, candles, setup) {
  const chart = smartMoneyChartConfig(symbol, candles, setup);
  const response = await fetch("https://quickchart.io/chart", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      version: "4", format: "png", width: 1000, height: 650,
      devicePixelRatio: 1, backgroundColor: "#101923", chart
    }),
    signal: AbortSignal.timeout(CONFIG.requestTimeoutMs)
  });
  if (!response.ok) throw new Error(`Chart renderer HTTP ${response.status}`);
  const type = response.headers.get("content-type") || "";
  if (!type.includes("image/png")) throw new Error("Chart renderer did not return a PNG image.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length < 1000 || bytes.length > 8 * 1024 * 1024) {
    throw new Error("Rendered chart size is invalid.");
  }
  return bytes;
}

async function sendAnalysisReport(env, chatId, report) {
  let message = report.message;
  if (report.chart) {
    try {
      const bytes = await renderSmartMoneyChart(
        report.chart.symbol, report.chart.candles, report.chart.setup
      );
      await sendPhoto(
        env.TELEGRAM_BOT_TOKEN, chatId, bytes,
        `TMS M15 MARKET CHART • ${report.chart.symbol} • ${report.chart.setup.side || "WAIT"}`
      );
    } catch (error) {
      console.error("Smart money chart delivery failed:", errorText(error));
      message += "\n\n⚠️ Chart image could not be generated or delivered. The text analysis is still valid as a status report; no trade should be inferred.";
    }
  }
  return replyLong(env, chatId, message);
}

async function sendFullMarketScan(env, chatId) {
  const reports = await Promise.all(SYMBOLS.map(symbol => analyzeMarketReport(symbol)));
  for (const report of reports) await sendAnalysisReport(env, chatId, report);
  return reply(env, chatId,
    "📡 FULL MARKET SCAN COMPLETE\n\nEach instrument was sent as a separate analysis. Any attached chart is visual context only. WATCH and NO BIAS are not entry signals; only a confirmed setup contains entry, SL and TP."
  );
}

// --------------------------------------------------
// KV STORAGE AND SAFETY
// --------------------------------------------------

function hasKV(env) { return !!env.ALERTS; }

async function getKV(env, key) {
  if (!hasKV(env)) return null;
  return env.ALERTS.get(key);
}

async function putKV(env, key, value, options = {}) {
  if (!hasKV(env)) throw new Error("ALERTS KV binding unavailable.");
  return env.ALERTS.put(key, value, options);
}

async function getUser(env, chatId) {
  const value = await getKV(env, `user:${chatId}`);
  if (!value) return null;
  try { return JSON.parse(value); }
  catch {
    console.error("Invalid user KV record:", chatId);
    return null;
  }
}

async function updateStringIndex(env, key, value, shouldInclude, lockName) {
  if (!hasKV(env)) return false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const locked = await acquireBestEffortLock(env, lockName, 5);
    if (!locked) {
      await new Promise(resolve => setTimeout(resolve, 100));
      continue;
    }
    try {
      let values = [];
      const raw = await getKV(env, key);
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) values = parsed.map(String);
        } catch { console.error("Invalid KV index JSON:", key); }
      }
      const set = new Set(values);
      if (shouldInclude) set.add(String(value));
      else set.delete(String(value));
      await putKV(env, key, JSON.stringify([...set]));
      return true;
    } finally {
      await releaseLock(env, lockName);
    }
  }
  console.error("KV index update deferred because its lock was busy:", key);
  return false;
}

async function saveUser(env, chatId, user) {
  await putKV(env, `user:${chatId}`, JSON.stringify(user));
  const active = user?.notifications === true || user?.technicalSignals === true;
  try {
    await updateStringIndex(env, "subscribers:v1", chatId, active, "subscriber-index");
  } catch (error) {
    // User settings are already saved; index maintenance must not break the command.
    console.error("Subscriber index update failed:", errorText(error));
  }
}

// --------------------------------------------------
// TELEGRAM STARS SUBSCRIPTIONS
// --------------------------------------------------

const STARS_PLANS = {
  weekly: { stars: 400, days: 7, label: "Weekly Premium" },
  monthly: { stars: 1250, days: 30, label: "Monthly Premium" }
};

function activeSubscription(user, now = Date.now()) {
  const sub = user?.subscription;
  return !!sub && sub.status === "active" &&
    Number.isFinite(Date.parse(sub.expiresAt)) &&
    Date.parse(sub.expiresAt) > now;
}

function subscriptionStatusText(user) {
  const sub = user?.subscription;
  if (!activeSubscription(user)) {
    return "No active premium subscription. Use /plans to view options.";
  }
  return [
    "⭐ TMS FX SENTINEL PREMIUM",
    `Plan: ${STARS_PLANS[sub.plan]?.label || sub.plan}`,
    `Expires: ${formatTime(sub.expiresAt)}`,
    "Status: ACTIVE"
  ].join("\n");
}

function subscriptionTerms() {
  return [
    "📜 TMS FX SENTINEL — PREMIUM TERMS",
    "",
    "Premium access includes detailed instrument analysis, full market scans, technical BUY/SELL alerts, and historical backtesting.",
    "Basic market prices, general market news and the economic calendar remain free.",
    "",
    "Prices: 400 Stars for 7 days; 1,250 Stars for 30 days.",
    "Both plans are one-time purchases. They do not renew automatically. Renew manually when access expires.",
    "",
    "Premium access starts only after Telegram confirms successful payment. Access time is added to any unexpired premium period.",
    "Trading analysis is informational, can be inaccurate, and is not a guarantee of profit or a personal investment recommendation. TMS FX SENTINEL does not place trades or manage customer funds.",
    "For payment problems or refund requests, use /paysupport. Refunds are reviewed individually under applicable Telegram Stars rules and law.",
    "",
    "By sending /agree, you confirm that you have read and accept these terms."
  ].join("\n");
}

async function createStarsInvoice(env, chatId, telegramUserId, planName) {
  const plan = STARS_PLANS[planName];
  if (!plan) return reply(env, chatId, "Choose /subscribe weekly or /subscribe monthly.");
  if (!hasKV(env)) return reply(env, chatId, "Payments are temporarily unavailable because subscription storage is not configured.");
  const user = await getUser(env, chatId) || {};
  if (!user.termsAcceptedAt) {
    return reply(env, chatId, "Please read /terms and then send /agree before purchasing.");
  }
  const payload = `tmsstars:${planName}:${crypto.randomUUID()}`;
  const order = {
    payload, plan: planName, stars: plan.stars, days: plan.days,
    chatId: String(chatId), telegramUserId: String(telegramUserId),
    status: "pending", createdAt: new Date().toISOString()
  };
  await putKV(env, `stars:order:${payload}`, JSON.stringify(order), { expirationTtl: 86400 });
  try {
    await telegramCall(env.TELEGRAM_BOT_TOKEN, "sendInvoice", {
      chat_id: chatId,
      title: `TMS FX SENTINEL — ${plan.label}`,
      description: `${plan.days} days of premium market analysis and technical alerts.`,
      payload,
      provider_token: "",
      currency: "XTR",
      prices: [{ label: plan.label, amount: plan.stars }],
      start_parameter: `tms-${planName}`
    });
  } catch (error) {
    order.status = "invoice_failed";
    order.error = errorText(error);
    await putKV(env, `stars:order:${payload}`, JSON.stringify(order), { expirationTtl: 86400 });
    throw error;
  }
}

async function handlePreCheckout(env, query) {
  const queryId = query?.id;
  if (!queryId) return;
  let ok = false;
  let errorMessage = "This payment request is no longer valid. Please start again with /subscribe.";
  try {
    const payload = query.invoice_payload;
    const raw = payload ? await getKV(env, `stars:order:${payload}`) : null;
    const order = raw ? JSON.parse(raw) : null;
    ok = !!order && order.status === "pending" &&
      String(query.from?.id) === order.telegramUserId &&
      query.currency === "XTR" &&
      Number(query.total_amount) === order.stars;
  } catch (error) {
    console.error("Stars pre-checkout validation failed:", errorText(error));
    errorMessage = "Payment verification is temporarily unavailable. Please try again.";
  }
  await telegramCall(env.TELEGRAM_BOT_TOKEN, "answerPreCheckoutQuery", {
    pre_checkout_query_id: queryId,
    ok,
    ...(!ok ? { error_message: errorMessage } : {})
  });
}

async function handleSuccessfulStarsPayment(env, message) {
  const payment = message?.successful_payment;
  const chatId = message?.chat?.id;
  const telegramUserId = message?.from?.id;
  if (!payment || chatId == null || telegramUserId == null) return;
  if (payment.currency !== "XTR" || !payment.telegram_payment_charge_id) {
    throw new Error("Successful payment has invalid Stars currency or charge identifier.");
  }
  const payload = payment.invoice_payload;
  const orderKey = `stars:order:${payload}`;
  const raw = await getKV(env, orderKey);
  if (!raw) throw new Error("Successful Stars payment has no matching pending order.");
  const order = JSON.parse(raw);
  if (order.status === "paid") return;
  if (order.status !== "pending" ||
      String(order.chatId) !== String(chatId) ||
      String(order.telegramUserId) !== String(telegramUserId) ||
      Number(payment.total_amount) !== Number(order.stars)) {
    throw new Error("Successful Stars payment did not match its pending order.");
  }
  const chargeKey = `stars:charge:${payment.telegram_payment_charge_id}`;
  const existingChargeRaw = await getKV(env, chargeKey);
  const messageTime = Number(message.date) * 1000;
  const now = Number.isFinite(messageTime) && messageTime > 0 ? messageTime : Date.now();
  let charge;
  if (existingChargeRaw) {
    charge = JSON.parse(existingChargeRaw);
    if (charge.status !== "paid") throw new Error("This Stars charge is not in a refundable paid state.");
    if (String(charge.chatId) !== String(chatId) ||
        String(charge.telegramUserId) !== String(telegramUserId) ||
        Number(charge.stars) !== Number(order.stars)) {
      throw new Error("Stored Stars charge does not match this payment update.");
    }
  } else {
    const userBeforePayment = await getUser(env, chatId) || {};
    const existingExpiry = activeSubscription(userBeforePayment, now)
      ? Date.parse(userBeforePayment.subscription.expiresAt) : now;
    charge = {
      telegramPaymentChargeId: payment.telegram_payment_charge_id,
      providerPaymentChargeId: payment.provider_payment_charge_id || null,
      telegramUserId: String(telegramUserId), chatId: String(chatId),
      plan: order.plan, stars: order.stars, days: order.days,
      paidAt: new Date(now).toISOString(),
      expiresAt: new Date(existingExpiry + order.days * 86400000).toISOString(),
      status: "paid"
    };
    // Save the charge first. If a retry follows a partial failure, its original
    // expiry is reused rather than extending access a second time.
    await putKV(env, chargeKey, JSON.stringify(charge));
  }
  await rebuildSubscriptionFromCharges(env, chatId);
  const activatedUser = await getUser(env, chatId);
  const activatedExpiry = activatedUser?.subscription?.expiresAt;
  if (!activeSubscription(activatedUser)) {
    throw new Error("Stars payment was recorded, but subscription activation needs retry.");
  }
  order.status = "paid";
  order.paidAt = charge.paidAt;
  order.telegramPaymentChargeId = payment.telegram_payment_charge_id;
  await putKV(env, orderKey, JSON.stringify(order), { expirationTtl: 86400 * 365 });
  await reply(env, chatId, [
    "🎉 PAYMENT CONFIRMED — PREMIUM ACTIVATED",
    `Plan: ${STARS_PLANS[order.plan].label}`,
    `Paid: ${order.stars} Telegram Stars`,
    `Premium access until: ${formatTime(activatedExpiry)}`,
    "",
    "Use /myplan to check your subscription. Thank you for supporting TMS FX SENTINEL!"
  ].join("\n"));
}

function isBotOwner(env, telegramUserId) {
  return !!env.ADMIN_CHAT_ID && telegramUserId != null && String(telegramUserId) === String(env.ADMIN_CHAT_ID);
}

async function getSubOwnerIds(env) {
  const raw = await getKV(env, "subowners:v1");
  if (!raw) return [];
  try {
    const ids = JSON.parse(raw);
    return Array.isArray(ids) ? [...new Set(ids.map(String).filter(id => /^\d+$/.test(id)))].slice(0, 5) : [];
  } catch { console.error("Invalid sub-owner list in KV."); return []; }
}

async function isSubOwner(env, telegramUserId) {
  if (telegramUserId == null || isBotOwner(env, telegramUserId)) return false;
  return (await getSubOwnerIds(env)).includes(String(telegramUserId));
}

async function isPrivilegedUser(env, telegramUserId) {
  return isBotOwner(env, telegramUserId) || await isSubOwner(env, telegramUserId);
}

function trialIsActive(user, now = Date.now()) {
  const expiry = Date.parse(user?.trialExpiresAt || "");
  return Number.isFinite(expiry) && expiry > now;
}

async function ensureFreeTrial(env, chatId) {
  const user = await getUser(env, chatId) || {};
  if (!user.trialStartedAt) {
    const started = Date.now();
    user.trialStartedAt = new Date(started).toISOString();
    user.trialExpiresAt = new Date(started + 7 * 86400000).toISOString();
    await saveUser(env, chatId, user);
  }
  return user;
}

function trialStatusText(user) {
  if (trialIsActive(user)) {
    const days = Math.max(1, Math.ceil((Date.parse(user.trialExpiresAt) - Date.now()) / 86400000));
    return ["🎁 TMS FX SENTINEL — FREE TRIAL", "Status: ACTIVE", `Trial ends: ${formatTime(user.trialExpiresAt)}`, `Days remaining: ${days}`, "All customer analysis features are free during your 7-day trial.", "No payment is needed until the trial ends."].join("\n");
  }
  if (user?.trialExpiresAt) return "Your 7-day free trial has ended. Use /plans to choose a Premium subscription.";
  return subscriptionStatusText(user);
}

async function requirePremium(env, chatId, telegramUserId = chatId) {
  if (await isPrivilegedUser(env, telegramUserId)) return true;
  const user = await ensureFreeTrial(env, chatId);
  if (trialIsActive(user) || activeSubscription(user)) return true;
  await reply(env, chatId, "🎁 Your 7-day free trial has ended. Use /plans to activate Premium. Basic prices, general news and the economic calendar remain free.");
  return false;
}

async function rebuildSubscriptionFromCharges(env, chatId) {
  const charges = [];
  let cursor;
  do {
    const page = await env.ALERTS.list({ prefix: "stars:charge:", limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const key of page.keys || []) {
      const raw = await getKV(env, key.name);
      if (!raw) continue;
      try {
        const charge = JSON.parse(raw);
        if (String(charge.chatId) === String(chatId) && charge.status === "paid") charges.push(charge);
      } catch { console.error("Invalid Stars charge record:", key.name); }
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);

  charges.sort((a, b) => Date.parse(a.paidAt) - Date.parse(b.paidAt));
  let expiry = 0;
  let startedAt = null;
  let latest = null;
  for (const charge of charges) {
    const paidAt = Date.parse(charge.paidAt);
    const days = Number(charge.days) || STARS_PLANS[charge.plan]?.days;
    if (!Number.isFinite(paidAt) || !Number.isFinite(days) || days <= 0) continue;
    expiry = Math.max(expiry, paidAt) + days * 86400000;
    charge.expiresAt = new Date(expiry).toISOString();
    await putKV(env, `stars:charge:${charge.telegramPaymentChargeId}`, JSON.stringify(charge));
    startedAt ||= charge.paidAt;
    latest = charge;
  }
  const user = await getUser(env, chatId) || {};
  if (latest && expiry > Date.now()) {
    user.subscription = {
      plan: latest.plan, status: "active", startedAt,
      expiresAt: new Date(expiry).toISOString(),
      lastChargeId: latest.telegramPaymentChargeId
    };
  } else {
    delete user.subscription;
  }
  await saveUser(env, chatId, user);
}

async function refundStarsPayment(env, telegramUserId, chargeId) {
  if (!/^\d+$/.test(String(telegramUserId)) || !String(chargeId || "").trim()) {
    throw new Error("Usage: /refund <telegram_user_id> <telegram_payment_charge_id>");
  }
  const key = `stars:charge:${chargeId}`;
  const raw = await getKV(env, key);
  if (!raw) throw new Error("Stars charge record was not found.");
  const charge = JSON.parse(raw);
  if (String(charge.telegramUserId) !== String(telegramUserId)) {
    throw new Error("The Telegram user ID does not match this charge.");
  }
  if (charge.status !== "paid") {
    throw new Error(`This charge cannot be refunded from its current status: ${charge.status || "unknown"}.`);
  }
  const result = await telegramCall(env.TELEGRAM_BOT_TOKEN, "refundStarPayment", {
    user_id: Number(telegramUserId),
    telegram_payment_charge_id: chargeId
  });
  if (!result?.ok) throw new Error("Telegram did not confirm the Stars refund.");
  charge.status = "refunded";
  charge.refundedAt = new Date().toISOString();
  await putKV(env, key, JSON.stringify(charge));
  await rebuildSubscriptionFromCharges(env, charge.chatId);
  return "✅ Telegram confirmed the Stars refund and the customer's remaining premium time has been recalculated.";
}


async function migrateSubscriberIndex(env) {
  if (!hasKV(env) || await getKV(env, "subscribers-index-ready:v1")) return true;
  const retryAfter = Number(await getKV(env, "subscribers-index-retry:v1") || 0);
  if (retryAfter > Date.now()) return false;
  const locked = await acquireBestEffortLock(env, "subscriber-index-migration", 30);
  if (!locked) return false;
  try {
    if (await getKV(env, "subscribers-index-ready:v1")) return true;
    const ids = [];
    let cursor;
    do {
      const page = await env.ALERTS.list({
        prefix: "user:", limit: 1000, ...(cursor ? { cursor } : {})
      });
      for (const item of page.keys || []) {
        const chatId = item.name.slice(5);
        const user = await getUser(env, chatId);
        if (user?.notifications === true || user?.technicalSignals === true) ids.push(chatId);
      }
      cursor = page.list_complete ? undefined : page.cursor;
      if (!page.list_complete && !cursor) throw new Error("Subscriber migration listing returned no cursor.");
    } while (cursor);
    // Preserve subscriber changes made while the legacy scan was running.
    const currentRaw = await getKV(env, "subscribers:v1");
    if (currentRaw) {
      try {
        const current = JSON.parse(currentRaw);
        if (Array.isArray(current)) ids.push(...current.map(String));
      } catch { console.error("Invalid existing subscriber index during migration."); }
    }
    await putKV(env, "subscribers:v1", JSON.stringify([...new Set(ids)]));
    // Keep the index and migration marker durable together.
    await putKV(env, "subscribers-index-ready:v1", "1");
    return true;
  } catch (error) {
    console.error("One-time subscriber index migration deferred:", errorText(error));
    await putKV(env, "subscribers-index-retry:v1", String(Date.now() + 60 * 60 * 1000), { expirationTtl: 3600 });
    return false;
  } finally {
    await releaseLock(env, "subscriber-index-migration");
  }
}

async function listSubscribers(env) {
  if (!hasKV(env)) return [];
  await migrateSubscriberIndex(env);
  const raw = await getKV(env, "subscribers:v1");
  let chatIds = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) chatIds = [...new Set(parsed.map(String))];
    } catch { console.error("Invalid subscriber index JSON."); }
  }
  const subscribers = [];
  const stale = [];
  for (const chatId of chatIds) {
    const user = await getUser(env, chatId);
    if (user?.notifications === true || user?.technicalSignals === true) {
      subscribers.push({ chatId, user });
    } else stale.push(chatId);
  }
  for (const chatId of stale) {
    await updateStringIndex(env, "subscribers:v1", chatId, false, "subscriber-index");
  }
  return subscribers;
}

// KV locks are best-effort: Cloudflare KV is eventually consistent and does not
// provide atomic compare-and-set. They reduce duplicate runs but are not a mutex.
async function acquireBestEffortLock(env, name, ttlSeconds) {
  if (!hasKV(env)) return false;
  const key = `lock:${name}`;
  const existing = await getKV(env, key);
  if (existing) {
    const expires = Number(existing);
    if (Number.isFinite(expires) && expires > Date.now()) return false;
  }
  await putKV(env, key, String(Date.now() + ttlSeconds * 1000), {
    expirationTtl: minimumKvExpirationTtl(ttlSeconds)
  });
  return true;
}

async function releaseLock(env, name) {
  if (!hasKV(env)) return;
  try { await env.ALERTS.delete(`lock:${name}`); }
  catch (error) { console.error("Lock release failed:", errorText(error)); }
}

async function isUpdateProcessed(env, updateId) {
  if (!hasKV(env) || updateId == null) return false;
  return !!(await getKV(env, `update:${updateId}`));
}

async function markUpdateProcessed(env, updateId) {
  if (!hasKV(env) || updateId == null) return;
  await putKV(env, `update:${updateId}`, "1", {
    expirationTtl: CONFIG.updateDedupSeconds
  });
}

// --------------------------------------------------
// MARKET DATA
// --------------------------------------------------

async function getQuotes(symbols = SYMBOLS) {
  const params = new URLSearchParams();
  for (const symbol of symbols) params.append("symbols", symbol);
  const data = await fetchJSON(`${API}/latest?${params}`);
  let quotes;
  if (Array.isArray(data)) quotes = data;
  else if (Array.isArray(data.data)) quotes = data.data;
  else if (Array.isArray(data.quotes)) quotes = data.quotes;
  else if (data && typeof data === "object") {
    quotes = Object.entries(data).map(([symbol, q]) => ({ symbol, ...q }));
  } else quotes = [];
  return quotes.map(q => ({
    ...q,
    symbol: String(q.symbol || "").toUpperCase(),
    mid: Number(q.mid),
    bid: Number(q.bid),
    ask: Number(q.ask),
    timestamp: asTimestamp(q.timestamp)
  }));
}

function quoteIsValid(q) {
  if (!q || !SYMBOLS.includes(q.symbol) || q.stale === true) return false;
  if (!Number.isFinite(q.mid) || q.mid <= 0) return false;
  if (Number.isFinite(q.bid) && Number.isFinite(q.ask) &&
      (q.bid <= 0 || q.ask <= 0 || q.ask < q.bid)) return false;
  // A quote without a timestamp cannot be freshness-verified.
  if (!q.timestamp || Date.now() - q.timestamp > 15 * 60 * 1000 ||
      q.timestamp > Date.now() + 60 * 1000) return false;
  return true;
}

function quoteMessage(q) {
  const symbol = q.symbol || "Unknown";
  const digits = digitsFor(symbol);
  if (!quoteIsValid(q)) return `${symbol}: Quote unavailable, invalid or stale`;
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
  const bySymbol = new Map(quotes.map(q => [q.symbol, q]));
  return symbols.map(symbol => {
    const q = bySymbol.get(symbol);
    return q ? quoteMessage(q) : `${symbol}: Quote unavailable`;
  }).join("\n\n");
}

// --------------------------------------------------
// NEWS AND ECONOMIC CALENDAR
// --------------------------------------------------

async function getNews() {
  const data = await fetchJSON(`${API}/news/market?language=en&country=US&maxResults=30`);
  const items = Array.isArray(data) ? data : data.articles || data.results || [];
  return items.filter(item => item && typeof item === "object");
}

function newsKey(item) {
  return item.url || [item.title, item.publisher, item.publishedDate].join("|");
}

function newsMessage(item) {
  const relevance = classifyMarketNews(item);
  return [
    "📰 MARKET NEWS", "",
    item.title || "Untitled news",
    item.description || "",
    `Relevant markets: ${relevance.length ? relevance.map(newsInstrumentLabel).join(", ") : "General / not classified"}`,
    "Interpretation: Headline relevance only; not a BUY/SELL signal.",
    `Publisher: ${item.publisher || "Unknown"}`,
    `Published: ${formatTime(item.publishedDate)}`,
    item.url || ""
  ].filter(Boolean).join("\n");
}

async function getCalendar() {
  const data = await fetchJSON(`${API}/calendar/upcoming?importance=high&limit=20`);
  return Array.isArray(data) ? data : data.events || [];
}

function eventTime(event) {
  return asTimestamp(event?.time ?? event?.timestamp ?? event?.date);
}

function eventKey(event) {
  return String(event.id || event.eventId ||
    [event.name, event.countryCode, eventTime(event)].join("|"));
}

function compare(actual, forecast) {
  if (actual == null || forecast == null) return "Comparison unavailable";
  const a = Number(actual), f = Number(forecast);
  if (!Number.isFinite(a) || !Number.isFinite(f)) return "Comparison unavailable";
  return a > f ? "Above forecast" : a < f ? "Below forecast" : "In line with forecast";
}

function calendarMessage(event) {
  const released = event.actual != null;
  return [
    released ? "📊 ECONOMIC DATA RELEASED" : "📅 HIGH-IMPACT ECONOMIC EVENT", "",
    `Event: ${event.name || "Unknown event"}`,
    `Currency/Country: ${event.currency || event.countryCode || "Unknown"}`,
    `Importance: ${event.importance || "High"}`,
    `Time: ${formatTime(eventTime(event))}`,
    `Actual: ${event.actual ?? "Not released"}`,
    `Forecast: ${event.forecast ?? "Unavailable"}`,
    `Previous: ${event.previous ?? "Unavailable"}`,
    released ? `Result: ${compare(event.actual, event.forecast)}` : "",
    event.sourceUrl || ""
  ].filter(Boolean).join("\n");
}

// --------------------------------------------------
// NOTIFICATIONS
// --------------------------------------------------

async function activateNotifications(env, chatId) {
  const user = await getUser(env, chatId) || {};
  const [news, events] = await Promise.all([getNews(), getCalendar()]);
  user.notifications = true;
  user.newsSeen = uniqueList(news.map(newsKey));
  user.eventSeen = uniqueList(events.filter(e => e.actual != null).map(eventKey));
  user.alertedEvents = [];
  user.releasedEvents = [];
  user.createdAt ||= new Date().toISOString();
  await saveUser(env, chatId, user);
  return [
    "🔔 AUTOMATIC NOTIFICATIONS ACTIVATED", "",
    "News monitoring: ON",
    "High-impact calendar: ON",
    "Economic release alerts: ON",
    "Check interval: 5 minutes", "",
    "Existing news and released events are the starting baseline.",
    "Technical BUY/SELL alerts: separately controlled by /signalnotify.",
    "Use /stopnotify to switch OFF news/calendar alerts."
  ].join("\n");
}

async function notifyUser(env, chatId, message) {
  try { await reply(env, chatId, message); return true; }
  catch (error) {
    console.error("Notification delivery failed:", errorText(error));
    return false;
  }
}

async function runTechnicalSignalAlerts(env, subscribers, symbols = SYMBOLS) {
  const targets = subscribers.filter(x => x.user?.technicalSignals === true && activeSubscription(x.user));
  if (!targets.length) return;
  for (const symbol of symbols) {
    let report;
    try { report = await analyzeMarketReport(symbol); }
    catch (error) {
      console.error("Technical signal scan failed:", symbol, errorText(error));
      continue;
    }
    const message = report.message;
    if (!message.includes("OPPORTUNITY — WATCH") &&
        !message.includes("CONFIRMED BUY SETUP") &&
        !message.includes("CONFIRMED SELL SETUP")) continue;

    let chartBytes = null;
    let chartAttempted = false;
    const signatureParts = message.split("\n").filter(line =>
      line.includes("OPPORTUNITY — WATCH") ||
      line.includes("CONFIRMED BUY SETUP") ||
      line.includes("CONFIRMED SELL SETUP") ||
      line.startsWith("H1 liquidity sweep:") ||
      line.startsWith("M15 stage:") ||
      line.startsWith("Entry:"));
    const signature = `${symbol}:${signatureParts.join("|")}`;

    for (const target of targets) {
      const user = target.user;
      user.signalSeen ||= [];
      user.chartSeen ||= [];
      let changed = false;

      // Text and chart delivery are tracked independently. A failed photo is
      // retried next scan without duplicating a text alert already delivered;
      // a failed text is retried without re-sending a successful photo.
      if (report.chart && !user.chartSeen.includes(signature)) {
        if (!chartAttempted) {
          chartAttempted = true;
          try {
            chartBytes = await renderSmartMoneyChart(
              report.chart.symbol, report.chart.candles, report.chart.setup
            );
          } catch (error) {
            console.error("Signal chart rendering failed:", errorText(error));
          }
        }
        if (chartBytes) {
          try {
            await sendPhoto(
              env.TELEGRAM_BOT_TOKEN,
              target.chatId,
              chartBytes,
              `TMS SMART MONEY CHART • ${report.chart.symbol} • ${report.chart.setup.side}`
            );
            user.chartSeen = uniqueList([...user.chartSeen, signature], 300);
            changed = true;
          } catch (error) {
            console.error("Signal chart delivery failed:", target.chatId, errorText(error));
          }
        }
      }

      if (!user.signalSeen.includes(signature)) {
        if (await notifyUser(env, target.chatId, message)) {
          user.signalSeen = uniqueList([...user.signalSeen, signature], 300);
          changed = true;
        }
      }

      if (changed) {
        try { await saveUser(env, target.chatId, user); }
        catch (error) {
          console.error("Signal delivery state save failed:", target.chatId, errorText(error));
        }
      }
    }
  }
}
async function runScheduled(env) {
  if (!hasKV(env)) return;
  const locked = await acquireBestEffortLock(
    env, "scheduled-notifications", CONFIG.scheduledLockSeconds
  );
  if (!locked) {
    console.log("Scheduled task skipped: another run may be active.");
    return;
  }
  try {
    // The default Worker subrequest budget is shared by archive, market scans,
    // news/calendar and Telegram delivery. Rotate bounded batches so one cron
    // invocation cannot try to fetch all 8x3 archive candles plus 8x4 scans.
    const rotation = Number(await getKV(env, "scheduled-rotation:v1") || 0);
    const archiveSymbols = rotatingSymbols(SYMBOLS, rotation, 4);
    const signalSymbols = rotatingSymbols(SYMBOLS, rotation, 2);
    await putKV(env, "scheduled-rotation:v1", String((rotation + 2) % SYMBOLS.length));
    try { await captureCandleHistory(env, archiveSymbols); }
    catch (error) { console.error("Candle archive cycle failed:", errorText(error)); }
    const subscribers = await listSubscribers(env);
    if (!subscribers.length) return;
    try { await runTechnicalSignalAlerts(env, subscribers, signalSymbols); }
    catch (error) { console.error("Technical alert cycle failed:", errorText(error)); }
    const newsSubscribers = subscribers.filter(x => x.user?.notifications === true);
    if (!newsSubscribers.length) return;
    let news, events;
    try {
      [news, events] = await Promise.all([getNews(), getCalendar()]);
    } catch (error) {
      console.error("Scheduled data fetch failed:", errorText(error));
      return;
    }
    const now = Date.now();
    for (const { chatId, user } of newsSubscribers) {
      user.newsSeen ||= [];
      user.eventSeen ||= [];
      user.alertedEvents ||= [];
      user.releasedEvents ||= [];

      for (const item of news) {
        const key = newsKey(item);
        // Skip headlines with no defensible match to a monitored market.
        if (!classifyMarketNews(item).length || user.newsSeen.includes(key)) continue;
        if (await notifyUser(env, chatId, newsMessage(item))) user.newsSeen.push(key);
      }
      for (const event of events) {
        const key = eventKey(event);
        const timestamp = eventTime(event);
        if (!timestamp) continue;
        const released = event.actual != null;
        if (!released && timestamp >= now &&
            timestamp - now <= 30 * 60 * 1000 &&
            !user.alertedEvents.includes(key)) {
          if (await notifyUser(env, chatId, calendarMessage(event))) user.alertedEvents.push(key);
        }
        if (released && !user.eventSeen.includes(key) &&
            !user.releasedEvents.includes(key)) {
          if (await notifyUser(env, chatId, calendarMessage(event))) {
            user.eventSeen.push(key);
            user.releasedEvents.push(key);
          }
        }
      }
      user.newsSeen = uniqueList(user.newsSeen);
      user.eventSeen = uniqueList(user.eventSeen);
      user.alertedEvents = uniqueList(user.alertedEvents);
      user.releasedEvents = uniqueList(user.releasedEvents);
      try { await saveUser(env, chatId, user); }
      catch (error) {
        console.error("Subscriber KV save failed:", chatId, errorText(error));
      }
    }
  } finally {
    await releaseLock(env, "scheduled-notifications");
  }
}

// --------------------------------------------------
// HISTORICAL CANDLES
// --------------------------------------------------

async function getCandles(symbol, interval, limit = CONFIG.maxCandles) {
  if (!SYMBOLS.includes(symbol)) throw new Error("Unsupported symbol.");
  const duration = TIMEFRAME_MS[interval];
  if (!duration) throw new Error("Unsupported timeframe.");
  const url = `${API}/${symbol}/ohlc?interval=${encodeURIComponent(interval)}&limit=${limit}`;
  const data = await fetchJSON(url);
  const raw = Array.isArray(data) ? data :
    Array.isArray(data?.bars) ? data.bars :
    Array.isArray(data?.data) ? data.data :
    Array.isArray(data?.data?.bars) ? data.data.bars : null;
  if (!raw) throw new Error(`${symbol} ${interval}: API response has no bars array.`);
  const now = Date.now();
  const normalized = raw
    .filter(b => b && b.isOpen !== true)
    .map(b => ({
      time: b.openTime ?? b.time ?? b.timestamp,
      open: Number(b.open), high: Number(b.high),
      low: Number(b.low), close: Number(b.close)
    }))
    .filter(b => {
      const t = candleTime(b);
      return !!t && t + duration <= now && validOHLC(b);
    })
    .sort((a, b) => candleTime(a) - candleTime(b));
  const unique = [], seen = new Set();
  for (const bar of normalized) {
    const key = candleTime(bar);
    if (!seen.has(key)) { seen.add(key); unique.push(bar); }
  }
  if (!unique.length) throw new Error(`${symbol} ${interval}: no valid completed candles.`);
  return unique;
}

function utcDay(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function mergeCandleArrays(existing, incoming) {
  const byTime = new Map();
  for (const bar of existing || []) {
    const t = candleTime(bar);
    if (t && validOHLC(bar)) byTime.set(t, bar);
  }
  let changed = false;
  for (const bar of incoming || []) {
    const t = candleTime(bar);
    if (!t || !validOHLC(bar)) continue;
    const previous = byTime.get(t);
    if (!previous || previous.open !== bar.open || previous.high !== bar.high ||
        previous.low !== bar.low || previous.close !== bar.close) {
      byTime.set(t, bar);
      changed = true;
    }
  }
  return {
    bars: [...byTime.values()].sort((a, b) => candleTime(a) - candleTime(b)),
    changed
  };
}

// Capture completed candles into daily KV partitions. One key per timeframe/day
// stores selected symbol batches, keeping each scheduled invocation within its
// subrequest budget and avoiding concurrent per-symbol writes to the same key.
async function captureCandleHistory(env, symbols = SYMBOLS) {
  if (!hasKV(env)) return { captured: 0, failures: 0 };
  const requests = symbols.flatMap(symbol =>
    ["4h", "1h", "15m"].map(interval => ({ symbol, interval }))
  );
  const fetched = await Promise.allSettled(
    requests.map(async item => ({
      ...item,
      bars: await getCandles(item.symbol, item.interval)
    }))
  );
  const daily = new Map();
  let failures = 0;
  for (const result of fetched) {
    if (result.status !== "fulfilled") {
      failures++;
      console.error("Candle archive fetch failed:", errorText(result.reason));
      continue;
    }
    const { symbol, interval, bars } = result.value;
    for (const bar of bars) {
      const day = utcDay(candleTime(bar));
      const key = `${HISTORY_ARCHIVE_PREFIX}${interval}:${day}`;
      if (!daily.has(key)) daily.set(key, { interval, day, symbols: {} });
      const group = daily.get(key);
      (group.symbols[symbol] ||= []).push(bar);
    }
  }

  let captured = 0;
  for (const [key, group] of daily) {
    let stored = {};
    const raw = await getKV(env, key);
    if (raw) {
      try { stored = JSON.parse(raw) || {}; }
      catch { console.error("Invalid candle archive record:", key); }
    }
    let changed = false;
    for (const [symbol, bars] of Object.entries(group.symbols)) {
      const merged = mergeCandleArrays(stored[symbol], bars);
      if (merged.changed) {
        stored[symbol] = merged.bars;
        changed = true;
        captured += bars.length;
      }
    }
    if (changed) await putKV(env, key, JSON.stringify(stored));
  }
  console.log("Candle archive cycle:", JSON.stringify({ captured, failures, partitions: daily.size }));
  return { captured, failures };
}

function recentArchiveDays(count = 50) {
  const days = [];
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  for (let offset = 0; offset < count; offset++) {
    days.push(utcDay(today.getTime() - offset * 86400000));
  }
  return days;
}

async function readArchivedCandles(env, symbol, interval, limit) {
  if (!hasKV(env)) return [];
  const prefix = `${HISTORY_ARCHIVE_PREFIX}${interval}:`;
  const keys = recentArchiveDays(50).map(day => `${prefix}${day}`);
  const records = await Promise.all(keys.map(key => getKV(env, key)));
  const bars = [];
  for (const raw of records) {
    if (!raw) continue;
    try {
      const data = JSON.parse(raw);
      if (Array.isArray(data?.[symbol])) bars.push(...data[symbol]);
    } catch {
      console.error("Invalid candle archive JSON for", symbol, interval);
    }
  }
  return mergeCandleArrays([], bars).bars.slice(-limit);
}

async function historyArchiveStatus(env) {
  if (!hasKV(env)) return "Candle archive unavailable: KV binding is missing.";
  const lines = ["🗄️ TMS FX SENTINEL — CANDLE ARCHIVE"];
  for (const interval of ["4h", "1h", "15m"]) {
    const prefix = `${HISTORY_ARCHIVE_PREFIX}${interval}:`;
    const days = recentArchiveDays(50);
    const values = await Promise.all(days.map(day => getKV(env, `${prefix}${day}`)));
    const existing = days.filter((day, index) => values[index] !== null).sort();
    lines.push(`${interval}: ${existing.length} daily partitions`);
    lines.push(existing.length
      ? `Coverage: ${existing[0]} to ${existing.at(-1)}`
      : "Coverage: waiting for first capture");
  }
  lines.push("", "The archive grows from completed candles captured by the five-minute Worker schedule.");
  lines.push("Archive lookup uses direct daily-key reads; it does not scan the KV namespace.");
  return lines.join("\n");
}


// --------------------------------------------------
// TECHNICAL INDICATORS
// --------------------------------------------------

function ema(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;
  const k = 2 / (period + 1);
  let result = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) result = values[i] * k + result * (1 - k);
  return result;
}

function atr(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length < period + 1) return null;
  const ranges = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], p = bars[i - 1];
    ranges.push(Math.max(
      b.high - b.low,
      Math.abs(b.high - p.close),
      Math.abs(b.low - p.close)
    ));
  }
  const recent = ranges.slice(-period);
  if (recent.length < period) return null;
  return recent.reduce((a, b) => a + b, 0) / period;
}

function findSwings(bars, strength = 2, timeframe = null) {
  const highs = [], lows = [];
  const duration = timeframe ? TIMEFRAME_MS[timeframe] : null;
  for (let i = strength; i < bars.length - strength; i++) {
    let isHigh = true, isLow = true, continuous = true;
    if (duration) {
      for (let k = i - strength + 1; k <= i + strength; k++) {
        if (candleTime(bars[k]) - candleTime(bars[k - 1]) > duration * 1.5) {
          continuous = false;
          break;
        }
      }
    }
    if (!continuous) continue;
    for (let j = 1; j <= strength; j++) {
      if (bars[i].high <= bars[i - j].high || bars[i].high <= bars[i + j].high) isHigh = false;
      if (bars[i].low >= bars[i - j].low || bars[i].low >= bars[i + j].low) isLow = false;
    }
    if (isHigh) highs.push({ index: i, price: bars[i].high });
    if (isLow) lows.push({ index: i, price: bars[i].low });
  }
  return { highs, lows };
}

// --------------------------------------------------
// H1 MARKET STRUCTURE
// --------------------------------------------------

function getStructure(bars) {
  if (!Array.isArray(bars) || bars.length < 10) {
    return { direction: "UNKNOWN", reason: "Insufficient candles" };
  }
  let latestBreak = null;
  const start = Math.max(5, bars.length - 10);
  for (let i = start; i < bars.length; i++) {
    const candle = bars[i], previous = bars[i - 1];
    if (candleTime(candle) - candleTime(previous) > TIMEFRAME_MS["1h"] * 1.5) continue;
    const swings = findSwings(bars.slice(0, i), 2, "1h");
    const lastHigh = swings.highs.at(-1), lastLow = swings.lows.at(-1);
    const highPathContinuous = lastHigh &&
      countDataGaps(bars, "1h", lastHigh.index, i) === 0;
    const lowPathContinuous = lastLow &&
      countDataGaps(bars, "1h", lastLow.index, i) === 0;
    if (highPathContinuous && previous.close <= lastHigh.price &&
        candle.close > lastHigh.price) {
      latestBreak = { direction: "BULLISH", level: lastHigh.price, index: i, type: "BOS" };
    }
    if (lowPathContinuous && previous.close >= lastLow.price &&
        candle.close < lastLow.price) {
      latestBreak = { direction: "BEARISH", level: lastLow.price, index: i, type: "BOS" };
    }
  }
  if (latestBreak) return latestBreak;
  const swings = findSwings(bars, 2, "1h");
  if (swings.highs.length < 2 || swings.lows.length < 2) {
    return { direction: "UNKNOWN", reason: "Insufficient confirmed swings" };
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

// --------------------------------------------------
// H1 LIQUIDITY SWEEP
// --------------------------------------------------

function detectLiquiditySweep(bars) {
  if (!Array.isArray(bars) || bars.length < 20) return null;
  const start = Math.max(10, bars.length - CONFIG.sweepLookbackH1);
  // Deliberately use the newest qualifying sweep, even if it opposes the trend.
  // This avoids selecting an older favourable sweep while ignoring newer liquidity.
  for (let i = bars.length - 1; i >= start; i--) {
    const candle = bars[i];
    const swings = findSwings(bars.slice(0, i), 2, "1h");
    const recentHighs = swings.highs.slice(-CONFIG.sweepSwingLookback);
    const recentLows = swings.lows.slice(-CONFIG.sweepSwingLookback);
    const sweptHigh = recentHighs.filter(s => candle.high > s.price && candle.close < s.price).at(-1);
    const sweptLow = recentLows.filter(s => candle.low < s.price && candle.close > s.price).at(-1);
    const ageBars = bars.length - 1 - i;
    if (ageBars > CONFIG.maxSweepAgeH1) continue;
    // A later missing H1 interval makes the sweep's freshness uncertain.
    if (countDataGaps(bars, "1h", i, bars.length - 1) > 0) continue;
    const common = {
      index: i, time: candleTime(candle), ageBars,
      candleHigh: candle.high, candleLow: candle.low, candleClose: candle.close
    };
    if (sweptHigh && sweptLow) {
      return {
        ...common, direction: "AMBIGUOUS", sweptHigh: true, sweptLow: true,
        highLevel: sweptHigh.price, lowLevel: sweptLow.price,
        highExtreme: candle.high, lowExtreme: candle.low,
        reason: "Both liquidity sides swept."
      };
    }
    if (sweptLow) {
      return {
        ...common, direction: "BULLISH", sweptHigh: false, sweptLow: true,
        level: sweptLow.price, extreme: candle.low,
        reason: "Sell-side liquidity swept and candle closed back above."
      };
    }
    if (sweptHigh) {
      return {
        ...common, direction: "BEARISH", sweptHigh: true, sweptLow: false,
        level: sweptHigh.price, extreme: candle.high,
        reason: "Buy-side liquidity swept and candle closed back below."
      };
    }
  }
  return null;
}

// --------------------------------------------------
// H4 TREND
// --------------------------------------------------

function emaSeries(values, period) {
  if (!Array.isArray(values) || values.length < period) return [];
  const k = 2 / (period + 1);
  let current = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const out = Array(period - 1).fill(null);
  out.push(current);
  for (let i = period; i < values.length; i++) {
    current = values[i] * k + current * (1 - k);
    out.push(current);
  }
  return out;
}

function getTrend(bars) {
  const closes = bars.map(b => b.close);
  const series = emaSeries(closes, 100);
  if (series.length < 11 || series.at(-1) == null || series.at(-11) == null) return "UNKNOWN";
  const currentEMA = series.at(-1), olderEMA = series.at(-11);
  const last = bars.at(-1);
  if (last.close > currentEMA && currentEMA > olderEMA) return "BULLISH";
  if (last.close < currentEMA && currentEMA < olderEMA) return "BEARISH";
  return "NEUTRAL";
}

// --------------------------------------------------
// M15 DISPLACEMENT AND FVG
// --------------------------------------------------

function isDisplacementAt(bars, index, side) {
  if (index < 20 || index >= bars.length) return false;
  const candle = bars[index], previous = bars.slice(index - 20, index);
  const averageBody = previous.reduce((sum, b) => sum + Math.abs(b.close - b.open), 0) / previous.length;
  const body = Math.abs(candle.close - candle.open);
  if (!averageBody || body < averageBody * CONFIG.displacementMultiplier) return false;
  const range = candle.high - candle.low;
  if (range <= 0 || body / range < 0.6) return false;
  return side === "BUY" ? candle.close > candle.open : candle.close < candle.open;
}

function findFVGCreatedByDisplacement(bars, displacementIndex, side) {
  if (displacementIndex < 1 || displacementIndex + 1 >= bars.length) return null;
  const first = bars[displacementIndex - 1];
  const middle = bars[displacementIndex];
  const third = bars[displacementIndex + 1];
  const duration = TIMEFRAME_MS["15m"];
  if (candleTime(middle) - candleTime(first) > duration * 1.5 ||
      candleTime(third) - candleTime(middle) > duration * 1.5) return null;
  if (!isDisplacementAt(bars, displacementIndex, side)) return null;
  if (side === "BUY") {
    const low = first.high, high = third.low;
    if (high <= low || middle.close <= middle.open) return null;
    return {
      low, high, displacementIndex,
      confirmationIndex: displacementIndex + 1,
      displacementTime: candleTime(middle),
      createdTime: candleTime(third), side
    };
  }
  const low = third.high, high = first.low;
  if (high <= low || middle.close >= middle.open) return null;
  return {
    low, high, displacementIndex,
    confirmationIndex: displacementIndex + 1,
    displacementTime: candleTime(middle),
    createdTime: candleTime(third), side
  };
}

function findFVGRetest(bars, side, sweep) {
  if (!Array.isArray(bars) || bars.length < 25 || !sweep?.time) {
    return { sequence: null, stage: "DISPLACEMENT", reason: "Insufficient M15 history or missing sweep time." };
  }
  const sweepCloseTime = sweep.time + TIMEFRAME_MS["1h"];
  const firstEligible = bars.findIndex(b => candleTime(b) >= sweepCloseTime);
  if (firstEligible < 0) {
    return { sequence: null, stage: "DISPLACEMENT", reason: "No M15 candles after the completed H1 sweep." };
  }
  // Include the first M15 candle whose open is at/after the completed H1 sweep.
  // The confirmed FVG's third candle is separately required to be after sweepCloseTime.
  const start = Math.max(firstEligible, bars.length - CONFIG.fvgSearchBars);
  let sawDisplacement = false, sawFVG = false;
  const retestIndex = bars.length - 1;
  const retest = bars[retestIndex];
  for (let displacementIndex = retestIndex - 2; displacementIndex >= start; displacementIndex--) {
    if (!isDisplacementAt(bars, displacementIndex, side)) continue;
    sawDisplacement = true;
    const fvg = findFVGCreatedByDisplacement(bars, displacementIndex, side);
    if (!fvg) continue;
    sawFVG = true;
    if (fvg.createdTime < sweepCloseTime) continue;
    if (retestIndex <= fvg.confirmationIndex) continue;
    // If candles are missing after FVG confirmation, an earlier mitigation
    // may have occurred unseen; do not label the current candle a valid retest.
    if (countDataGaps(bars, "15m", fvg.confirmationIndex, retestIndex) > 0) continue;
    const touched = retest.low <= fvg.high && retest.high >= fvg.low;
    if (!touched) continue;
    if (side === "BUY") {
      if (retest.close > fvg.low && retest.close > retest.open) {
        return {
          sequence: { ...fvg, retestIndex, retestTime: candleTime(retest), entry: retest.close },
          stage: "CONFIRMED",
          reason: "Completed displacement, FVG and later bullish retest."
        };
      }
    } else if (retest.close < fvg.high && retest.close < retest.open) {
      return {
        sequence: { ...fvg, retestIndex, retestTime: candleTime(retest), entry: retest.close },
        stage: "CONFIRMED",
        reason: "Completed displacement, FVG and later bearish retest."
      };
    }
  }
  if (!sawDisplacement) return {
    sequence: null, stage: "DISPLACEMENT",
    reason: "No qualifying post-sweep displacement candle."
  };
  if (!sawFVG) return {
    sequence: null, stage: "FVG",
    reason: "Displacement found, but no valid FVG was confirmed."
  };
  return {
    sequence: null, stage: "RETEST",
    reason: "FVG found, but the latest candle did not confirm a later retest."
  };
}

// --------------------------------------------------
// SHARED STRATEGY ENGINE
// --------------------------------------------------

function evaluateSetup(h4, h1, m15, symbol = "EURUSD", cachedContext = null) {
  const base = {
    side: "WAIT", trend: "UNKNOWN",
    structure: { direction: "UNKNOWN", reason: "Not evaluated" },
    sweep: null, displacement: false, fvg: null,
    volatility: null, stage: "HISTORY"
  };
  if (h4.length < CONFIG.minimumH4 || h1.length < CONFIG.minimumH1 ||
      m15.length < CONFIG.minimumM15) {
    return { ...base, reason: "Insufficient completed candle history." };
  }
  const trend = cachedContext?.trend ?? getTrend(h4);
  const structure = cachedContext?.structure ?? getStructure(h1);
  const sweep = cachedContext?.sweep ?? detectLiquiditySweep(h1);
  const volatility = atr(m15, 14);
  const current = { ...base, trend, structure, sweep, volatility };
  if (!volatility || volatility <= 0) {
    return { ...current, stage: "RISK", reason: "M15 volatility unavailable." };
  }
  if (trend !== "BULLISH" && trend !== "BEARISH") {
    return { ...current, stage: "TREND", reason: "H4 trend is neutral or unknown." };
  }
  if (structure.direction !== trend) {
    return { ...current, stage: "STRUCTURE", reason: "H1 structure does not agree with H4 trend." };
  }
  if (!sweep || sweep.direction !== trend) {
    return { ...current, stage: "SWEEP", reason: "No recent H1 liquidity sweep aligned with the trend." };
  }
  const side = trend === "BULLISH" ? "BUY" : "SELL";
  const result = findFVGRetest(m15, side, sweep);
  if (!result.sequence) return { ...current, stage: result.stage, reason: result.reason };
  const sequence = result.sequence;
  const signalCandle = m15[sequence.retestIndex];
  const entry = sequence.entry;
  const recent = m15.slice(Math.max(0, sequence.retestIndex - 5), sequence.retestIndex + 1);
  const recentLow = Math.min(...recent.map(b => b.low));
  const recentHigh = Math.max(...recent.map(b => b.high));
  const stop = side === "BUY"
    ? Math.min(recentLow, sweep.extreme, sequence.low) - volatility * CONFIG.stopAtrBuffer
    : Math.max(recentHigh, sweep.extreme, sequence.high) + volatility * CONFIG.stopAtrBuffer;
  const riskPlan = buildRiskTargets(symbol, side, entry, stop, volatility, h1, CONFIG);
  if (!riskPlan.ok) {
    return { ...current, displacement: true, fvg: sequence, stage: "RISK", reason: riskPlan.reason };
  }
  return {
    side, trend, structure, sweep, displacement: true,
    fvg: sequence, entry, stop: riskPlan.stop, tp1: riskPlan.tp1,
    tp2: riskPlan.tp2, target: riskPlan.tp2, risk: riskPlan.risk,
    stopPips: riskPlan.stopPips, tp1Pips: riskPlan.tp1Pips,
    tp2Pips: riskPlan.tp2Pips, tp1R: riskPlan.tp1R, tp2R: riskPlan.tp2R,
    volatility, signalTime: candleTime(signalCandle),
    stage: "CONFIRMED", reason: "All strategy conditions and pip-risk/target checks passed."
  };
}

function createSetup(h4, h1, m15, symbol) { return evaluateSetup(h4, h1, m15, symbol); }

// Early directional watch: never present this as an entry.
function getOpportunity(setup) {
  if (setup.side === "BUY" || setup.side === "SELL") return { status: "CONFIRMED", side: setup.side, reason: setup.reason };
  if ((setup.trend === "BULLISH" || setup.trend === "BEARISH") && setup.structure?.direction === setup.trend) {
    if (setup.stage === "RISK") return { status: "NO_BIAS", side: "WAIT", reason: "Risk validation failed. No trade is permitted." };
    const side = setup.trend === "BULLISH" ? "BUY" : "SELL";
    let reason = setup.reason || "Waiting for confirmation.";
    if (setup.stage === "SWEEP") reason = setup.sweep
      ? `Latest sweep is ${setup.sweep.direction}; waiting for a ${setup.trend} liquidity sweep.`
      : `Waiting for a ${setup.trend} liquidity sweep.`;
    else if (setup.stage === "DISPLACEMENT") reason = "Trend, structure and liquidity agree; waiting for M15 displacement.";
    else if (setup.stage === "FVG") reason = "Waiting for a valid M15 fair value gap.";
    else if (setup.stage === "RETEST") reason = "M15 displacement and FVG found; waiting for a later retest.";
    else if (setup.stage === "RISK") reason = "Risk validation failed. No entry is permitted.";
    return { status: "WATCH", side, reason };
  }
  return { status: "NO_BIAS", side: "WAIT", reason: setup.reason || "H4 trend and H1 structure are not aligned." };
}

// --------------------------------------------------
// LIVE MARKET ANALYSIS
// --------------------------------------------------

async function getAnalysisCandles(symbol) {
  const [h4, h1, m15] = await Promise.all([
    getCandles(symbol, "4h"), getCandles(symbol, "1h"), getCandles(symbol, "15m")
  ]);
  return { h4, h1, m15 };
}

async function analyzeMarketReport(symbol) {
  if (!SYMBOLS.includes(symbol)) return { message: "Unsupported symbol. Use /market.", chart: null };
  try {
    const [{ h4, h1, m15 }, quotes] = await Promise.all([
      getAnalysisCandles(symbol), getQuotes([symbol])
    ]);
    const quote = quotes.find(q => q.symbol === symbol);
    if (!quoteIsValid(quote)) {
      return { message: `⚠️ ${symbol}: Current quote is invalid or stale. Analysis withheld.`, chart: null };
    }
    const setup = createSetup(h4, h1, m15, symbol);
    const opportunity = getOpportunity(setup);
    const d = digitsFor(symbol);
    if (opportunity.status === "NO_BIAS") return {
      chart: { symbol, candles: m15, setup: { ...setup, side: "WAIT" } },
      message: [
        `📊 TMS FX SENTINEL — ${symbol}`, `Engine: ${STRATEGY_VERSION}`,
        `H4 trend: ${setup.trend}`, `H1 structure: ${setup.structure?.direction || "UNKNOWN"}`,
        `H1 structure type: ${setup.structure?.type || "Not confirmed"}`, `M15 stage: ${setup.stage}`,
        "", "⏸️ NO TRADE BIAS", opportunity.reason,
        "Next: wait for H4 trend and H1 structure to align.",
        "A context chart is attached for visual monitoring; it is not an entry signal."
      ].join("\n")
    };
    if (opportunity.status === "WATCH") return {
      chart: { symbol, candles: m15, setup: { ...setup, side: opportunity.side } },
      message: [
        `📊 TMS FX SENTINEL — ${symbol}`, `🟡 ${opportunity.side} OPPORTUNITY — WATCH`,
        `Engine: ${STRATEGY_VERSION}`, `Reference price: ${num(quote.mid, d)}`,
        `H4 trend: ${setup.trend}`,
        `H1 structure: ${setup.structure?.direction || "UNKNOWN"} (${setup.structure?.type || "not confirmed"})`,
        `H1 liquidity sweep: ${setup.sweep?.direction || "Not detected"}`,
        `Sweep age: ${setup.sweep ? setup.sweep.ageBars + " H1 bars" : "N/A"}`,
        `M15 stage: ${setup.stage}`, `Next confirmation: ${opportunity.reason}`,
        "", "NO ENTRY YET — do not open a trade from this watch alert.",
        "An entry, SL and TP will be issued only after the complete trigger confirms.",
        "A context chart is attached for visual monitoring; it is not an entry signal."
      ].join("\n")
    };
    return {
      message: [
        `📊 TMS FX SENTINEL — ${symbol}`, `🚨 CONFIRMED ${setup.side} SETUP`,
        `Engine: ${STRATEGY_VERSION}`, `H4 trend: ${setup.trend}`,
        `H1 structure: ${setup.structure.direction} (${setup.structure.type || "confirmed"})`,
        `H1 liquidity sweep: ${setup.sweep.direction}`,
        `Sweep age: ${setup.sweep.ageBars} H1 bars`, `Sweep time: ${formatTime(setup.sweep.time)}`,
        `M15 displacement: ${formatTime(setup.fvg.displacementTime)}`,
        `FVG confirmation: ${formatTime(setup.fvg.createdTime)}`,
        `FVG zone: ${num(setup.fvg.low, d)} - ${num(setup.fvg.high, d)}`,
        `Retest time: ${formatTime(setup.fvg.retestTime)}`,
        `Entry: ${num(setup.entry, d)}`,
        `Stop loss: ${num(setup.stop, d)} (${setup.stopPips.toFixed(1)} pips)`,
        `Take profit 1 (50%): ${num(setup.tp1, d)} (${setup.tp1Pips.toFixed(1)} pips; ${setup.tp1R.toFixed(2)}R)`,
        `Take profit 2 (remaining 50%): ${num(setup.tp2, d)} (${setup.tp2Pips.toFixed(1)} pips; ${setup.tp2R.toFixed(2)}R)`,
        `Risk rule: SL 20-${CONFIG.maxStopPips} pips | TP1 minimum ${CONFIG.minTP1Pips} pips | TP2 nearest confirmed H1 swing beyond TP1`, "",
        "M15 chart: attached above when chart rendering is available.",
        "Signal is based on completed candles. Check spread and execution before any trade.",
        "Experimental research only. No orders are placed."
      ].join("\n"),
      chart: { symbol, candles: m15, setup }
    };
  } catch (error) {
    console.error("Analysis error:", errorText(error));
    return { message: `⚠️ ${symbol}: Analysis unavailable.\n${errorText(error)}`, chart: null };
  }
}

async function analyzeMarket(symbol) {
  return (await analyzeMarketReport(symbol)).message;
}

async function scanAllMarkets() {
  const results = [];
  for (const symbol of SYMBOLS) results.push(await analyzeMarket(symbol));
  return [
    "📡 TMS FX SENTINEL — FULL MARKET SCAN", "",
    results.join("\n\n━━━━━━━━━━━━━━\n\n"), "",
    "WATCH = directional opportunity, not an entry. CONFIRMED BUY/SELL includes entry, SL and TP."
  ].join("\n");
}

// --------------------------------------------------
// BACKTEST ENGINE
// --------------------------------------------------

function closedHistoryAt(bars, timeframe, signalCloseTime) {
  const duration = TIMEFRAME_MS[timeframe];
  return bars.filter(bar => candleTime(bar) + duration <= signalCloseTime);
}

async function getBacktestCandles(env, symbol) {
  const live = await getAnalysisCandles(symbol);
  const [archivedH4, archivedH1, archivedM15] = await Promise.all([
    readArchivedCandles(env, symbol, "4h", BACKTEST_HISTORY_LIMITS["4h"]),
    readArchivedCandles(env, symbol, "1h", BACKTEST_HISTORY_LIMITS["1h"]),
    readArchivedCandles(env, symbol, "15m", BACKTEST_HISTORY_LIMITS["15m"])
  ]);
  return {
    h4: mergeCandleArrays(archivedH4, live.h4).bars.slice(-BACKTEST_HISTORY_LIMITS["4h"]),
    h1: mergeCandleArrays(archivedH1, live.h1).bars.slice(-BACKTEST_HISTORY_LIMITS["1h"]),
    m15: mergeCandleArrays(archivedM15, live.m15).bars.slice(-BACKTEST_HISTORY_LIMITS["15m"])
  };
}

function newDiagnostics(h4, h1, m15) {
  return {
    h4Candles: h4.length, h1Candles: h1.length, m15Candles: m15.length,
    h4Coverage: historyCoverage(h4, "4h"),
    h1Coverage: historyCoverage(h1, "1h"),
    m15Coverage: historyCoverage(m15, "15m"),
    evaluated: 0, insufficientHistory: 0, skippedDuringTrade: 0,
    trendRejected: 0, structureRejected: 0, sweepRejected: 0,
    displacementRejected: 0, fvgRejected: 0, retestRejected: 0, invalidRisk: 0,
    dataGapWarnings: 0,
    gapStats: {
      h4: gapDiagnostics(h4, "4h"),
      h1: gapDiagnostics(h1, "1h"),
      m15: gapDiagnostics(m15, "15m")
    },
    firstTrend: null, lastTrend: null, trendTransitions: 0,
    trendBullish: 0, trendBearish: 0, trendNeutral: 0, trendUnknown: 0,
    h1Bullish: 0, h1Bearish: 0, h1Range: 0, h1Unknown: 0,
    alignedTrendStructure: 0,
    sweepBullish: 0, sweepBearish: 0, sweepAmbiguous: 0, sweepNone: 0,
    sweepAgeTotal: 0, sweepAgeMax: 0,
    alignedBullishSweep: 0, alignedBullishOppositeSweep: 0,
    alignedBullishNoSweep: 0, alignedBullishAmbiguous: 0,
    alignedBearishSweep: 0, alignedBearishOppositeSweep: 0,
    alignedBearishNoSweep: 0, alignedBearishAmbiguous: 0,
    buySetups: 0, sellSetups: 0
  };
}

function countSetupRejection(diagnostics, setup) {
  if (setup.stage === "TREND") diagnostics.trendRejected++;
  else if (setup.stage === "STRUCTURE") diagnostics.structureRejected++;
  else if (setup.stage === "SWEEP") diagnostics.sweepRejected++;
  else if (setup.stage === "DISPLACEMENT") diagnostics.displacementRejected++;
  else if (setup.stage === "FVG") diagnostics.fvgRejected++;
  else if (setup.stage === "RETEST") diagnostics.retestRejected++;
  else if (setup.stage === "RISK") diagnostics.invalidRisk++;
}

function recordDiagnostics(d, setup, signalCloseTime) {
  const trendSnapshot = { direction: setup.trend, time: signalCloseTime };
  if (!d.firstTrend) d.firstTrend = trendSnapshot;
  if (d.lastTrend && d.lastTrend.direction !== setup.trend) d.trendTransitions++;
  d.lastTrend = trendSnapshot;
  if (setup.trend === "BULLISH") d.trendBullish++;
  else if (setup.trend === "BEARISH") d.trendBearish++;
  else if (setup.trend === "NEUTRAL") d.trendNeutral++;
  else d.trendUnknown++;

  const structure = setup.structure?.direction;
  if (structure === "BULLISH") d.h1Bullish++;
  else if (structure === "BEARISH") d.h1Bearish++;
  else if (structure === "RANGE") d.h1Range++;
  else d.h1Unknown++;

  const sweep = setup.sweep;
  if (sweep?.direction === "BULLISH") d.sweepBullish++;
  else if (sweep?.direction === "BEARISH") d.sweepBearish++;
  else if (sweep?.direction === "AMBIGUOUS") d.sweepAmbiguous++;
  else d.sweepNone++;

  if (sweep) {
    d.sweepAgeTotal += sweep.ageBars;
    d.sweepAgeMax = Math.max(d.sweepAgeMax, sweep.ageBars);
  }

  if (setup.trend === "BULLISH" && structure === "BULLISH") {
    d.alignedTrendStructure++;
    if (sweep?.direction === "BULLISH") d.alignedBullishSweep++;
    else if (sweep?.direction === "BEARISH") d.alignedBullishOppositeSweep++;
    else if (sweep?.direction === "AMBIGUOUS") d.alignedBullishAmbiguous++;
    else d.alignedBullishNoSweep++;
  } else if (setup.trend === "BEARISH" && structure === "BEARISH") {
    d.alignedTrendStructure++;
    if (sweep?.direction === "BEARISH") d.alignedBearishSweep++;
    else if (sweep?.direction === "BULLISH") d.alignedBearishOppositeSweep++;
    else if (sweep?.direction === "AMBIGUOUS") d.alignedBearishAmbiguous++;
    else d.alignedBearishNoSweep++;
  }
}

async function backtestSymbol(env, symbol) {
  const { h4, h1, m15 } = await getBacktestCandles(env, symbol);
  const diagnostics = newDiagnostics(h4, h1, m15);
  if (h4.length < CONFIG.minimumH4 || h1.length < CONFIG.minimumH1 ||
      m15.length < CONFIG.minimumM15) {
    return { symbol, error: "Not enough valid historical candles.", diagnostics };
  }

  let wins = 0, losses = 0, unresolved = 0, unresolvedGap = 0, unresolvedEnd = 0, skipped = 0;
  let netR = 0, grossWinR = 0, grossLossR = 0, partialRealizedR = 0, unresolvedPartialTrades = 0, equity = 0, peak = 0, maxDrawdown = 0;
  let lastExitIndex = -1;
  let cachedContextKey = "";
  let cachedContext = null;
  const trades = [];

  for (let i = 40; i < m15.length - 1; i++) {
    if (i <= lastExitIndex) {
      skipped++;
      diagnostics.skippedDuringTrade++;
      continue;
    }
    const signalBar = m15[i];
    const signalCloseTime = candleTime(signalBar) + TIMEFRAME_MS["15m"];
    const h4History = closedHistoryAt(h4, "4h", signalCloseTime);
    const h1History = closedHistoryAt(h1, "1h", signalCloseTime);
    const m15History = m15.slice(0, i + 1);
    if (h4History.length < CONFIG.minimumH4 || h1History.length < CONFIG.minimumH1 ||
        m15History.length < CONFIG.minimumM15) {
      diagnostics.insufficientHistory++;
      continue;
    }
    diagnostics.evaluated++;

    // Gaps are reported, not used as a blanket rejection. Swing and FVG
    // detection separately require contiguous candles where adjacency matters.
    const recentH4Start = Math.max(0, h4History.length - 12);
    const recentH1Start = Math.max(0, h1History.length - 15);
    const recentM15Start = Math.max(0, m15History.length - 40);
    const contextGaps =
      countDataGaps(h4History, "4h", recentH4Start) +
      countDataGaps(h1History, "1h", recentH1Start) +
      countDataGaps(m15History, "15m", recentM15Start);
    if (contextGaps > 0) diagnostics.dataGapWarnings++;

    // H4/H1 context changes less frequently than M15. Reuse it for all M15
    // candles sharing the same latest completed H4 and H1 bars; strategy rules
    // and candle-close boundaries remain unchanged.
    const contextKey = `${h4History.length}:${candleTime(h4History.at(-1))}|${h1History.length}:${candleTime(h1History.at(-1))}`;
    if (contextKey !== cachedContextKey) {
      cachedContext = {
        trend: getTrend(h4History),
        structure: getStructure(h1History),
        sweep: detectLiquiditySweep(h1History)
      };
      cachedContextKey = contextKey;
    }
    // One shared strategy evaluation drives both the decision and its diagnostics.
    const setup = evaluateSetup(h4History, h1History, m15History, symbol, cachedContext);
    recordDiagnostics(diagnostics, setup, signalCloseTime);
    if (setup.side === "WAIT") {
      countSetupRejection(diagnostics, setup);
      continue;
    }

    // Entry must be generated by the candle currently being evaluated.
    if (setup.fvg.retestIndex !== m15History.length - 1 ||
        setup.signalTime !== candleTime(signalBar)) {
      diagnostics.retestRejected++;
      continue;
    }

    if (setup.side === "BUY") diagnostics.buySetups++;
    else diagnostics.sellSetups++;

    const { entry, stop, tp1, tp2, risk } = setup;
    if (![entry, stop, tp1, tp2, risk].every(Number.isFinite) || risk <= 0) {
      diagnostics.invalidRisk++;
      continue;
    }

    let outcome = null, exitIndex = -1, exitPrice = null, gapIndex = -1;
    let tp1Hit = false, realizedR = 0;
    for (let j = i + 1; j < m15.length; j++) {
      const bar = m15[j];
      // A trade crossing a missing interval cannot be scored fairly.
      if (candleTime(bar) - candleTime(m15[j - 1]) > TIMEFRAME_MS["15m"] * 1.5) {
        gapIndex = j;
        break;
      }
      const hitStop = setup.side === "BUY" ? bar.low <= stop : bar.high >= stop;
      const hitTP1 = setup.side === "BUY" ? bar.high >= tp1 : bar.low <= tp1;
      const hitTP2 = setup.side === "BUY" ? bar.high >= tp2 : bar.low <= tp2;
      // OHLC bars cannot reveal intrabar order. If stop and a target are both
      // touched before TP1, score the stop first (conservative assumption).
      if (hitStop) {
        outcome = tp1Hit ? "PARTIAL_STOP" : "LOSS";
        realizedR += tp1Hit ? -(1 - CONFIG.tp1CloseFraction) : -1;
        exitIndex = j; exitPrice = stop; break;
      }
      if (!tp1Hit && hitTP1) {
        tp1Hit = true;
        realizedR += CONFIG.tp1CloseFraction * setup.tp1R;
      }
      if (tp1Hit && hitTP2) {
        outcome = "WIN";
        realizedR += (1 - CONFIG.tp1CloseFraction) * setup.tp2R;
        exitIndex = j; exitPrice = tp2; break;
      }
    }

    if (!outcome) {
      unresolved++;
      // TP1 is realized even when the remaining position cannot be scored
      // because the data ends or contains a gap. Keep it separate from
      // closed-trade netR so unresolved exposure is never called a closed win.
      if (tp1Hit) {
        partialRealizedR += realizedR;
        unresolvedPartialTrades++;
      }
      if (gapIndex >= 0) {
        unresolvedGap++;
        lastExitIndex = gapIndex;
        trades.push({
          side: setup.side, entryTime: setup.signalTime, entry, stop, tp1, tp2,
          outcome: "UNRESOLVED_GAP", resultR: null, realizedR, tp1Hit,
          note: "Price path crossed a missing M15 interval; later backtest periods continue."
        });
        continue;
      }
      unresolvedEnd++;
      lastExitIndex = m15.length - 1;
      trades.push({
        side: setup.side, entryTime: setup.signalTime, entry, stop, tp1, tp2,
        outcome: "UNRESOLVED_END", resultR: null, realizedR, tp1Hit
      });
      break;
    }

    const resultR = realizedR;
    trades.push({
      side: setup.side, entryTime: setup.signalTime,
      exitTime: candleTime(m15[exitIndex]), entry, exit: exitPrice,
      stop, tp1, tp2, outcome, resultR, tp1Hit
    });
    if (resultR > 0) {
      wins++;
      grossWinR += resultR;
    } else {
      losses++;
      grossLossR += Math.abs(resultR);
    }
    netR += resultR;
    equity += resultR;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
    lastExitIndex = exitIndex;
  }

  const closedTrades = wins + losses;
  const winRate = closedTrades ? wins / closedTrades * 100 : 0;
  const profitFactor = grossLossR > 0 ? grossWinR / grossLossR : grossWinR > 0 ? null : 0;
  const expectancy = closedTrades ? netR / closedTrades : 0;
  const sweepCount = diagnostics.sweepBullish + diagnostics.sweepBearish + diagnostics.sweepAmbiguous;
  const averageSweepAge = sweepCount ? diagnostics.sweepAgeTotal / sweepCount : 0;
  return {
    symbol, wins, losses, unresolved, unresolvedGap, unresolvedEnd, skipped, closedTrades, winRate,
    profitFactor, netR, partialRealizedR, unresolvedPartialTrades, expectancy, maxDrawdown, averageSweepAge,
    diagnostics, trades
  };
}

// --------------------------------------------------
// BACKTEST REPORTS
// --------------------------------------------------

function coverageLine(label, coverage) {
  return [
    `${label}:`, `First: ${formatTime(coverage.first)}`,
    `Last: ${formatTime(coverage.last)}`, `Observed gaps: ${coverage.gaps}`
  ].join("\n");
}

function backtestReport(result) {
  const d = result.diagnostics;
  if (result.error) {
    return [
      `⚠️ BACKTEST — ${result.symbol}`, result.error, "",
      `H4 candles: ${d.h4Candles}`, `H1 candles: ${d.h1Candles}`,
      `M15 candles: ${d.m15Candles}`
    ].join("\n");
  }
  return [
    `📊 BACKTEST — ${result.symbol}`,
    `Engine: ${STRATEGY_VERSION}`, "",
    `H4 candles loaded: ${d.h4Candles}`,
    `H1 candles loaded: ${d.h1Candles}`,
    `M15 candles loaded: ${d.m15Candles}`, "",
    "HISTORICAL COVERAGE",
    coverageLine("H4", d.h4Coverage),
    coverageLine("H1", d.h1Coverage),
    coverageLine("M15", d.m15Coverage), "",
    `Bars evaluated: ${d.evaluated}`,
    `Insufficient history: ${d.insufficientHistory}`,
    `Bars skipped during open trade: ${d.skippedDuringTrade}`,
    `Signal contexts with any >1.5-candle interval (same gap may recur): ${d.dataGapWarnings}`,
    "DATA GAP CLASSIFICATION — WHOLE LOADED WINDOW",
    ...["h4", "h1", "m15"].map(tf => {
      const g = d.gapStats[tf];
      return `${tf.toUpperCase()}: ${g.total} intervals; ${g.weekend} cross weekends; ${g.nonWeekend} do not cross weekends; largest ${g.largestMinutes} minutes`;
    }),
    "Non-weekend intervals need review; they are not automatically missing candles.", "",
    "H4 TREND DISTRIBUTION",
    `First evaluated trend: ${d.firstTrend ? d.firstTrend.direction + " (" + formatTime(d.firstTrend.time) + ")" : "N/A"}`,
    `Last evaluated trend: ${d.lastTrend ? d.lastTrend.direction + " (" + formatTime(d.lastTrend.time) + ")" : "N/A"}`,
    `Trend direction transitions: ${d.trendTransitions}`,
    `Bullish: ${d.trendBullish}`, `Bearish: ${d.trendBearish}`,
    `Neutral: ${d.trendNeutral}`, `Unknown: ${d.trendUnknown}`, "",
    "H1 STRUCTURE DISTRIBUTION",
    `Bullish: ${d.h1Bullish}`, `Bearish: ${d.h1Bearish}`,
    `Range: ${d.h1Range}`, `Unknown: ${d.h1Unknown}`, "",
    `Trend rejected: ${d.trendRejected}`,
    `Structure rejected: ${d.structureRejected}`,
    `Trend/structure aligned: ${d.alignedTrendStructure}`, "",
    "H1 LIQUIDITY SWEEPS",
    `Bullish: ${d.sweepBullish}`, `Bearish: ${d.sweepBearish}`,
    `Ambiguous: ${d.sweepAmbiguous}`, `None: ${d.sweepNone}`,
    `Maximum sweep age: ${d.sweepAgeMax} H1 bars`,
    `Average sweep age: ${result.averageSweepAge.toFixed(2)} H1 bars`, "",
    "SWEEPS DURING BULLISH ALIGNMENT",
    `Correct bullish sweeps: ${d.alignedBullishSweep}`,
    `Opposite bearish sweeps: ${d.alignedBullishOppositeSweep}`,
    `Ambiguous: ${d.alignedBullishAmbiguous}`,
    `None: ${d.alignedBullishNoSweep}`, "",
    "SWEEPS DURING BEARISH ALIGNMENT",
    `Correct bearish sweeps: ${d.alignedBearishSweep}`,
    `Opposite bullish sweeps: ${d.alignedBearishOppositeSweep}`,
    `Ambiguous: ${d.alignedBearishAmbiguous}`,
    `None: ${d.alignedBearishNoSweep}`, "",
    `Sweep rejected: ${d.sweepRejected}`,
    `Displacement rejected: ${d.displacementRejected}`,
    `FVG rejected: ${d.fvgRejected}`,
    `Retest rejected: ${d.retestRejected}`,
    `Invalid risk: ${d.invalidRisk}`, "",
    `BUY setups: ${d.buySetups}`, `SELL setups: ${d.sellSetups}`, "",
    `Closed trades: ${result.closedTrades}`,
    `Wins: ${result.wins}`, `Losses: ${result.losses}`,
    `Unresolved: ${result.unresolved}`,
    `Unresolved at data gap: ${result.unresolvedGap}`,
    `Unresolved at history end: ${result.unresolvedEnd}`,
    `Skipped: ${result.skipped}`, "",
    `Win rate: ${result.winRate.toFixed(2)}%`,
    `Profit factor: ${result.profitFactor === null ? "N/A" : result.profitFactor.toFixed(2)}`,
    `Net result (closed trades): ${result.netR.toFixed(2)}R`,
    `Realized TP1 on unresolved trades: ${result.partialRealizedR.toFixed(2)}R across ${result.unresolvedPartialTrades} trade(s)`,
    `Expectancy (closed trades only): ${result.expectancy.toFixed(3)}R`,
    `Maximum drawdown: ${result.maxDrawdown.toFixed(2)}R`, "",
    "Sequence: H4 trend → H1 structure → H1 sweep → M15 displacement → FVG confirmation → later retest.",
    "Entry assumption: Retest candle close.",
    "Exit model: Close 50% at TP1 (1.5R); hold remaining 50% for TP2 (3R) or original SL.",
    "If TP1 is hit and remaining size later hits original SL, net result is +0.25R before costs.",
    "Same-candle SL/TP: Stop loss first when OHLC cannot establish intrabar order.",
    "Spread/slippage: Not included; historical cost data unavailable.",
    "History depth: Limited to the provider's available rolling candle window.",
    "This is not a multi-year or statistically conclusive backtest.",
    "No future candles are used to confirm a setup.",
    "Historical results do not guarantee future performance."
  ].join("\n");
}

async function enqueueBacktestAll(env, chatId, updateId) {
  if (!env.BACKTEST_QUEUE) throw new Error("Backtest queue binding unavailable.");
  if (!hasKV(env)) throw new Error("ALERTS KV binding unavailable.");

  // Reuse this chat's active job instead of enqueueing duplicates.
  const latestJobId = await getKV(env, `backtest-latest:${chatId}`);
  if (latestJobId) {
    const latestRaw = await getKV(env, `backtest-job:${latestJobId}`);
    if (latestRaw) {
      try {
        const latestJob = JSON.parse(latestRaw);
        if (isBacktestJobActive(latestJob)) {
          const completed = new Set((latestJob.symbolsCompleted || []).filter(symbol => SYMBOLS.includes(symbol))).size;
          return `⏳ A full backtest is already ${latestJob.status || "active"} (${completed}/${SYMBOLS.length} instruments). Use /backtest status to check progress; I won't start a duplicate.`;
        }
      } catch {
        console.error("Latest backtest job record is unreadable; starting a fresh job.");
      }
    }
  }

  const jobId = String(updateId ?? `manual-${Date.now()}`);
  const jobKey = `backtest-job:${jobId}`;
  const existing = await getKV(env, jobKey);
  if (existing) return "⏳ This full backtest is already queued or running. I’ll send the report when it finishes.";

  const job = {
    jobId,
    chatId: String(chatId),
    symbols: SYMBOLS,
    createdAt: new Date().toISOString(),
    status: "queued",
    finalSent: false,
    symbolsCompleted: [],
    symbolsFailed: [],
    symbolDispatchedAt: Object.fromEntries(SYMBOLS.map(symbol => [symbol, Date.now()]))
  };
  await putKV(env, jobKey, JSON.stringify(job), { expirationTtl: 86400 });
  await putKV(env, `backtest-latest:${chatId}`, jobId, { expirationTtl: 86400 });
  await updateStringIndex(env, "backtest-active:v1", jobId, true, "backtest-index");

  try {
    await env.BACKTEST_QUEUE.sendBatch(
      SYMBOLS.map((symbol, index) => ({
        body: {
          type: "backtest_symbol",
          jobId,
          symbol,
          chatId: String(chatId)
        }
      }))
    );
  } catch (error) {
    try { await env.ALERTS.delete(jobKey); } catch {}
    await updateStringIndex(env, "backtest-active:v1", jobId, false, "backtest-index");
    throw error;
  }

  return "⏳ Full backtest queued for all eight instruments. You can continue using the bot; I’ll send the combined report when it finishes.";
}

async function finalizeBacktestJob(env, jobKey, job) {
  if (job.finalSent || job.finalizing) return false;
  const reports = [];
  for (const symbol of SYMBOLS) {
    const report = await getKV(env, `backtest-report:${job.jobId}:${symbol}`);
    if (!report) return false;
    reports.push(report);
  }
  // KV has no atomic compare-and-set. This short-lived claim reduces duplicate
  // finalizers; recovery clears stale claims if a Worker is interrupted.
  const now = Date.now();
  if (job.finalizingAt && now - job.finalizingAt < 10 * 60 * 1000) return false;
  job.finalizing = true;
  job.finalizingAt = now;
  job.status = "finalizing";
  await putKV(env, jobKey, JSON.stringify(job), { expirationTtl: 86400 });
  const fullReport = [
    "📡 TMS FX SENTINEL — FULL BACKTEST",
    `Engine: ${STRATEGY_VERSION}`, "",
    reports.join("\n\n━━━━━━━━━━━━━━\n\n")
  ].join("\n");
  await replyLong(env, job.chatId, fullReport);
  job.finalSent = true;
  job.finalizing = false;
  job.status = "completed";
  job.completedAt = new Date().toISOString();
  await putKV(env, jobKey, JSON.stringify(job), { expirationTtl: 86400 });
  await updateStringIndex(env, "backtest-active:v1", job.jobId, false, "backtest-index");
  return true;
}

async function processBacktestQueue(batch, env) {
  for (const message of batch.messages) {
    try {
      const body = message.body || {};
      if (body.type !== "backtest_symbol" || !body.jobId || !SYMBOLS.includes(body.symbol)) {
        message.ack();
        continue;
      }
      const jobKey = `backtest-job:${body.jobId}`;
      const rawJob = await getKV(env, jobKey);
      if (!rawJob) {
        message.retry({ delaySeconds: 30 });
        continue;
      }
      const job = JSON.parse(rawJob);
      if (job.status === "completed" || job.finalSent) {
        message.ack();
        continue;
      }
      job.status = "running";
      job.currentSymbol = body.symbol;
      job.startedAt ||= new Date().toISOString();
      job.updatedAt = new Date().toISOString();
      const reportKey = `backtest-report:${body.jobId}:${body.symbol}`;
      let report = await getKV(env, reportKey);
      if (!report) {
        try {
          report = backtestReport(await backtestSymbol(env, body.symbol));
        } catch (error) {
          report = `⚠️ ${body.symbol}: ${errorText(error)}`;
        }
        await putKV(env, reportKey, report, { expirationTtl: 86400 });
      }
      job.symbolsCompleted = uniqueList([...(job.symbolsCompleted || []), body.symbol], SYMBOLS.length);
      job.currentSymbol = null;
      job.lastCompletedSymbol = body.symbol;
      job.symbolsFailed = job.symbolsFailed || [];
      await putKV(env, jobKey, JSON.stringify(job), { expirationTtl: 86400 });
      await finalizeBacktestJob(env, jobKey, job);
      message.ack();
    } catch (error) {
      console.error("Backtest queue message failed:", errorText(error));
      message.retry({ delaySeconds: 30 });
    }
  }
}

async function recoverBacktestJobs(env) {
  if (!hasKV(env) || !env.BACKTEST_QUEUE) return;
  const rawIndex = await getKV(env, "backtest-active:v1");
  let jobIds = [];
  if (rawIndex) {
    try {
      const parsed = JSON.parse(rawIndex);
      if (Array.isArray(parsed)) jobIds = [...new Set(parsed.map(String))];
    } catch { console.error("Invalid active backtest index JSON."); }
  }
  const stale = [];
  for (const jobId of jobIds) {
    const jobKey = `backtest-job:${jobId}`;
    const raw = await getKV(env, jobKey);
    if (!raw) { stale.push(jobId); continue; }
    let job;
    try { job = JSON.parse(raw); } catch { stale.push(jobId); continue; }
    if (!job?.jobId || !job.chatId || job.finalSent || job.status === "completed") {
      stale.push(jobId);
      continue;
    }
    const age = Date.now() - Date.parse(job.updatedAt || job.createdAt || 0);
    if (job.status === "finalizing" && age < 10 * 60 * 1000) continue;
    const completed = new Set(job.symbolsCompleted || []);
    const dispatched = job.symbolDispatchedAt || {};
    const now = Date.now();
    const missing = SYMBOLS.filter(symbol => !completed.has(symbol));
    for (const symbol of missing) {
      if (dispatched[symbol] && now - dispatched[symbol] < 10 * 60 * 1000) continue;
      await env.BACKTEST_QUEUE.send({
        type: "backtest_symbol", jobId: job.jobId, symbol, chatId: job.chatId
      });
      dispatched[symbol] = now;
    }
    job.symbolDispatchedAt = dispatched;
    job.status = "running";
    job.updatedAt = new Date().toISOString();
    if (job.finalizingAt && now - job.finalizingAt >= 10 * 60 * 1000) {
      job.finalizing = false;
      job.finalizingAt = null;
    }
    await putKV(env, jobKey, JSON.stringify(job), { expirationTtl: 86400 });
    if (missing.length === 0) await finalizeBacktestJob(env, jobKey, job);
  }
  for (const jobId of stale) {
    await updateStringIndex(env, "backtest-active:v1", jobId, false, "backtest-index");
  }
}

async function backtestAll(env) {
  const reports = [];
  for (const symbol of SYMBOLS) {
    try { reports.push(backtestReport(await backtestSymbol(env, symbol))); }
    catch (error) { reports.push(`⚠️ ${symbol}: ${errorText(error)}`); }
  }
  return [
    "📡 TMS FX SENTINEL — FULL BACKTEST",
    `Engine: ${STRATEGY_VERSION}`, "",
    reports.join("\n\n━━━━━━━━━━━━━━\n\n")
  ].join("\n");
}

// --------------------------------------------------
// TELEGRAM COMMAND HANDLER
// --------------------------------------------------

async function handleCommand(env, update) {
  if (update.pre_checkout_query) {
    return handlePreCheckout(env, update.pre_checkout_query);
  }
  if (update.message?.successful_payment) {
    return handleSuccessfulStarsPayment(env, update.message);
  }
  const message = update.message;
  if (!message || typeof message.text !== "string") return;
  const chatId = message.chat?.id;
  if (chatId == null) return;
  const parts = message.text.trim().split(/\s+/);
  const command = parts[0].split("@")[0].toLowerCase();
  const argument = (parts[1] || "").toUpperCase();

  try {
    if (command === "/plans") {
      if (isBotOwner(env, message.from?.id)) return reply(env, chatId, "👑 OWNER ACCESS\nAll features enabled. No subscription or payment required.");
      if (await isSubOwner(env, message.from?.id)) return reply(env, chatId, "🛡️ SUB-OWNER ACCESS\nPrivileged features enabled. No subscription required. Only the main owner can manage sub-owners.");
      const user = await ensureFreeTrial(env, chatId);
      return reply(env, chatId, [
        "⭐ TMS FX SENTINEL PREMIUM PLANS", "",
        "🎁 First 7 days: FREE full-feature customer trial",
        "After the trial:",
        "7 days — 400 Telegram Stars",
        "30 days — 1,250 Telegram Stars",
        "",
        "Premium: detailed analysis, full market scans and technical BUY/SELL alerts.",
        "Free after trial: market prices, general news and economic calendar.",
        "Purchases are one-time; no automatic renewal.",
        trialIsActive(user) ? `Your free trial ends: ${formatTime(user.trialExpiresAt)}` : "Your free trial has ended.",
        "Read /terms, send /agree, then /subscribe weekly or /subscribe monthly after the trial."
      ].join("\n"));
    }
    if (command === "/terms") return replyLong(env, chatId, subscriptionTerms());
    if (command === "/agree") {
      const user = await getUser(env, chatId) || {};
      user.chatId = String(chatId);
      user.termsAcceptedAt = new Date().toISOString();
      await saveUser(env, chatId, user);
      return reply(env, chatId, "✅ Terms accepted. You can now purchase with /subscribe weekly or /subscribe monthly.");
    }
    if (command === "/subscribe") {
      if (await isPrivilegedUser(env, message.from?.id)) return reply(env, chatId, "👑 Your privileged account has full access. You do not need to subscribe.");
      const user = await ensureFreeTrial(env, chatId);
      if (trialIsActive(user)) return reply(env, chatId, `🎁 Your 7-day free trial is active until ${formatTime(user.trialExpiresAt)}. No payment is needed now; you can subscribe after it ends.`);
      const plan = (parts[1] || "").toLowerCase();
      if (!STARS_PLANS[plan]) return reply(env, chatId, "Choose /subscribe weekly (400 Stars) or /subscribe monthly (1,250 Stars).");
      if (message.chat?.type && message.chat.type !== "private") {
        return reply(env, chatId, "For account security, subscriptions can only be purchased in a private chat with the bot.");
      }
      return createStarsInvoice(env, chatId, message.from?.id ?? chatId, plan);
    }
    if (command === "/myplan") {
      if (isBotOwner(env, message.from?.id)) return reply(env, chatId, "👑 OWNER ACCESS\nStatus: ACTIVE\nPremium features: UNRESTRICTED\nSubscription payment: NOT REQUIRED");
      if (await isSubOwner(env, message.from?.id)) return reply(env, chatId, "🛡️ SUB-OWNER ACCESS\nStatus: ACTIVE\nPremium/back-office features: ENABLED\nSub-owner management: MAIN OWNER ONLY");
      return reply(env, chatId, trialStatusText(await ensureFreeTrial(env, chatId)));
    }
    if (command === "/mytelegramid") {
      const telegramUserId = message.from?.id;
      const response = [`Your Telegram user ID: ${telegramUserId ?? "unavailable"}`];
      if (env.ADMIN_CHAT_ID && telegramUserId != null &&
          String(telegramUserId) === String(env.ADMIN_CHAT_ID)) {
        response.push("Use this numeric ID as ADMIN_CHAT_ID in the Worker settings.");
      }
      return reply(env, chatId, response.join("\n"));
    }
    if (command === "/subowners" || command === "/subowner") {
      if (!isBotOwner(env, message.from?.id) || message.chat?.type !== "private") {
        return reply(env, chatId, "⛔ Only the main owner can manage sub-owners, in a private chat.");
      }
      if (command === "/subowners" || parts.length === 1) {
        const ids = await getSubOwnerIds(env);
        return reply(env, chatId, [
          "🛡️ TMS FX SENTINEL — SUB-OWNERS",
          `Slots used: ${ids.length}/5`,
          ids.length ? ids.map((id, i) => `${i + 1}. ${id}`).join("\n") : "No sub-owners added yet.",
          "",
          "Add: /subowner add TELEGRAM_ID",
          "Remove: /subowner remove TELEGRAM_ID",
          "Only you, the main owner, can change this list."
        ].join("\n"));
      }
      const action = (parts[1] || "").toLowerCase();
      const targetId = parts[2] || "";
      if (!["add", "remove"].includes(action) || !/^\d{5,20}$/.test(targetId)) {
        return reply(env, chatId, "Usage: /subowner add TELEGRAM_ID or /subowner remove TELEGRAM_ID");
      }
      if (String(targetId) === String(env.ADMIN_CHAT_ID)) return reply(env, chatId, "That ID is already the main owner.");
      const ids = await getSubOwnerIds(env);
      if (action === "add") {
        if (ids.includes(targetId)) return reply(env, chatId, "That Telegram account is already a sub-owner.");
        if (ids.length >= 5) return reply(env, chatId, "The sub-owner limit is 5. Remove one before adding another.");
        ids.push(targetId);
        await putKV(env, "subowners:v1", JSON.stringify(ids));
        return reply(env, chatId, `✅ Sub-owner added: ${targetId}\nThey now have privileged access. Only you can manage this list.`);
      }
      if (!ids.includes(targetId)) return reply(env, chatId, "That Telegram account is not on the sub-owner list.");
      await putKV(env, "subowners:v1", JSON.stringify(ids.filter(id => id !== targetId)));
      return reply(env, chatId, `✅ Sub-owner removed: ${targetId}\nTheir privileged access has been revoked.`);
    }
    if (command === "/refund") {
      const requesterId = message.from?.id;
      if (message.chat?.type !== "private" || !env.ADMIN_CHAT_ID ||
          requesterId == null || String(requesterId) !== String(env.ADMIN_CHAT_ID)) {
        return reply(env, chatId, "⛔ This command is restricted to the configured bot owner in a private chat.");
      }
      const telegramUserId = parts[1];
      const chargeId = parts[2];
      return reply(env, chatId, await refundStarsPayment(env, telegramUserId, chargeId));
    }
    if (command === "/paysupport") {
      const user = await getUser(env, chatId);
      const issue = message.text.trim().slice("/paysupport".length).trim();
      if (!issue) {
        return reply(env, chatId, [
          "💬 TMS FX SENTINEL PAYMENT SUPPORT",
          "Send /paysupport followed by a short description of your payment issue.",
          "Your Telegram Stars charge reference is stored after successful payment for verification and refund review.",
          "Do not send passwords, login codes, wallet seed phrases or private keys.",
          "In-bot support forwarding requires the owner to configure ADMIN_CHAT_ID."
        ].join("\n"));
      }
      if (!env.ADMIN_CHAT_ID) {
        return reply(env, chatId, "Payment support forwarding is not configured yet. Please contact the TMS FX SENTINEL owner through the official channel where you received the bot. Your payment record remains stored for verification.");
      }
      const chargeId = user?.subscription?.lastChargeId;
      const chargeRaw = chargeId ? await getKV(env, `stars:charge:${chargeId}`) : null;
      await reply(env, env.ADMIN_CHAT_ID, [
        "🆘 TMS FX SENTINEL PAYMENT SUPPORT REQUEST",
        `Telegram user ID: ${message.from?.id ?? chatId}`,
        `Chat ID: ${chatId}`,
        `Telegram username: @${message.from?.username || "not provided"}`,
        `Latest charge: ${chargeId || "not recorded"}`,
        chargeRaw ? `Charge record: ${chargeRaw}` : "",
        "",
        "Issue:",
        issue.slice(0, 2500)
      ].filter(Boolean).join("\n"));
      return reply(env, chatId, "✅ Your payment support request has been forwarded to the bot owner.");
    }
    if (command === "/start") {
      const user = await ensureFreeTrial(env, chatId);
      user.chatId = String(chatId);
      user.started = true;
      await saveUser(env, chatId, user);
      const privileged = await isPrivilegedUser(env, message.from?.id);
      const owner = isBotOwner(env, message.from?.id);
      const commands = [
        "👋 WELCOME TO TMS FX SENTINEL", "",
        "🎁 Your first 7 days are FREE — full customer analysis access.",
        "/market — All prices", "/gold — Gold price",
        "/forex — Forex prices", "/news — Gold, FX and BTC news",
        "/calendar — Economic calendar",
        "/analyze XAUUSD — Analyse an instrument",
        "/scan — Scan all eight instruments",
        "/signals — Strategy overview",
        "/autonotify — News/calendar alerts",
        "/signalnotify — Automatic BUY/SELL alerts",
        "/stopsignals — Stop technical alerts",
        "/stopnotify — Stop news/calendar alerts",
        "/notifystatus — Alert status", "/status — Bot status",
        "/plans — Trial and Premium plans", "/myplan — Trial/subscription status",
        "/paysupport — Payment support", "/mytelegramid — Show Telegram ID",
        "/help — Customer commands"
      ];
      if (privileged) commands.splice(2, 1);
      if (owner) commands.push(
        "", "👑 OWNER CONTROLS",
        "/backtest XAUUSD|all|status — Backtesting",
        "/history — Archived candle coverage",
        "/subowners — View sub-owners",
        "/subowner add ID|remove ID — Manage up to 5 sub-owners",
        "/refund — Stars refund");
      else if (privileged) commands.push(
        "", "🛡️ SUB-OWNER CONTROLS",
        "/backtest XAUUSD|all|status — Backtesting",
        "/history — Archived candle coverage");
      return reply(env, chatId, commands.join("\n"));
    }
    if (command === "/help") {
      const privileged = await isPrivilegedUser(env, message.from?.id);
      const owner = isBotOwner(env, message.from?.id);
      const commands = [
        "📖 TMS FX SENTINEL CUSTOMER COMMANDS", "",
        "/market", "/gold", "/forex", "/news", "/calendar",
        "/analyze XAUUSD", "/scan", "/signals", "/autonotify", "/signalnotify",
        "/stopsignals", "/stopnotify", "/notifystatus", "/status",
        "/plans", "/myplan", "/paysupport", "/mytelegramid"
      ];
      if (privileged) commands.push("/backtest XAUUSD|all|status", "/history");
      if (owner) commands.push("/subowners", "/subowner add ID|remove ID", "/refund <telegram_user_id> <charge_id>");
      if (!privileged) commands.push("/terms", "/agree", "/subscribe weekly|monthly");
      return reply(env, chatId, commands.join("\n"));
    }
    if (command === "/market") return replyLong(env, chatId, await marketMessage(SYMBOLS));
    if (command === "/gold") return reply(env, chatId, await marketMessage(["XAUUSD"]));
    if (command === "/forex") return replyLong(env, chatId, await marketMessage(FOREX));
    if (command === "/news") {
      const news = await getNews();
      const requestedMarket = argument || "ALL";
      const filtered = filterMarketNews(news, requestedMarket);
      return replyLong(env, chatId, filtered.length
        ? filtered.slice(0, 10).map(newsMessage).join("\n\n──────────\n\n")
        : requestedMarket === "ALL"
          ? "No relevant Gold, FX or Bitcoin headlines are available from the current news feed."
          : `No ${requestedMarket} headlines found in the current Biquote news feed. The feed may not provide dedicated coverage for that market.`);
    }
    if (command === "/calendar") {
      const events = await getCalendar();
      return replyLong(env, chatId, events.length
        ? events.slice(0, 10).map(calendarMessage).join("\n\n──────────\n\n")
        : "No high-impact events available.");
    }
    if (command === "/history") {
      if (!(await isPrivilegedUser(env, message.from?.id))) return reply(env, chatId, "⛔ Historical archive diagnostics are restricted to the owner and authorized sub-owners.");
      return replyLong(env, chatId, await historyArchiveStatus(env));
    }
    if (command === "/analyze") {
      if (!(await requirePremium(env, chatId, message.from?.id ?? chatId))) return;
      const report = await analyzeMarketReport(argument || "XAUUSD");
      return sendAnalysisReport(env, chatId, report);
    }
    if (command === "/scan") {
      if (!(await requirePremium(env, chatId, message.from?.id ?? chatId))) return;
      return sendFullMarketScan(env, chatId);
    }
    if (command === "/backtest" && argument === "STATUS") {
      if (!(await isPrivilegedUser(env, message.from?.id))) return reply(env, chatId, "⛔ Backtesting is an internal tool, available only to the main owner and authorized sub-owners.");
      const jobId = await getKV(env, `backtest-latest:${chatId}`);
      if (!jobId) return reply(env, chatId, "No recent backtest job found for this chat.");
      const raw = await getKV(env, `backtest-job:${jobId}`);
      if (!raw) return reply(env, chatId, "The latest backtest record has expired.");
      let job;
      try { job = JSON.parse(raw); }
      catch { return reply(env, chatId, "The latest backtest record is unreadable."); }
      const done = new Set((job.symbolsCompleted || []).filter(symbol => SYMBOLS.includes(symbol))).size;
      const displayStatus = job.finalSent || job.status === "completed"
        ? "completed"
        : done === SYMBOLS.length ? "finalizing" : job.status || "unknown";
      return reply(env, chatId, [
        "📊 BACKTEST JOB STATUS",
        `Job ${job.jobId}: ${displayStatus} — ${done}/${SYMBOLS.length} instruments`,
        job.currentSymbol ? `Currently processing: ${job.currentSymbol}` : "",
        job.lastCompletedSymbol ? `Last completed: ${job.lastCompletedSymbol}` : "",
        job.updatedAt ? `Last update: ${formatTime(job.updatedAt)}` : ""
      ].filter(Boolean).join("\n"));
    }
    if (command === "/backtest") {
      if (!(await isPrivilegedUser(env, message.from?.id))) return reply(env, chatId, "⛔ Backtesting is an internal tool, available only to the main owner and authorized sub-owners.");
      if (argument === "ALL") {
        return reply(env, chatId, await enqueueBacktestAll(env, chatId, update.update_id));
      }
      const symbol = argument || "XAUUSD";
      if (!SYMBOLS.includes(symbol)) {
        return reply(env, chatId, "Unsupported symbol. Use /backtest XAUUSD or /backtest EURUSD.");
      }
      await reply(env, chatId, `⏳ Running ${STRATEGY_VERSION} backtest for ${symbol}...`);
      return replyLong(env, chatId, backtestReport(await backtestSymbol(env, symbol)));
    }
    if (command === "/autonotify") {
      return reply(env, chatId, await activateNotifications(env, chatId));
    }
    if (command === "/signalnotify") {
      if (!(await requirePremium(env, chatId, message.from?.id ?? chatId))) return;
      const user = await getUser(env, chatId) || {};
      user.chatId = String(chatId); user.technicalSignals = true; user.signalSeen ||= [];
      await saveUser(env, chatId, user);
      return reply(env, chatId, [
        "📡 TECHNICAL BUY/SELL ALERTS ACTIVATED",
        "Monitoring: XAUUSD and seven major FX pairs",
        "Early WATCH alerts: ON",
        "Confirmed BUY/SELL alerts with entry, SL and TP: ON",
        "Each pair is checked on a rotating schedule (about every 20 minutes)",
        "Use /stopsignals to disable."
      ].join("\n"));
    }
    if (command === "/stopsignals") {
      const user = await getUser(env, chatId) || {};
      user.technicalSignals = false; await saveUser(env, chatId, user);
      return reply(env, chatId, "🔕 Technical BUY/SELL alerts stopped. Use /signalnotify to reactivate.");
    }
    if (command === "/stopnotify") {
      const user = await getUser(env, chatId) || {};
      user.notifications = false;
      await saveUser(env, chatId, user);
      return reply(env, chatId, "🔕 Notifications stopped. Use /autonotify to reactivate.");
    }
    if (command === "/notifystatus") {
      const user = await getUser(env, chatId);
      return reply(env, chatId, [
        `Automatic notifications: ${user?.notifications ? "ON 🟢" : "OFF 🔴"}`,
        "News/calendar checks: Every 5 minutes",
        `Technical BUY/SELL alerts: ${user?.technicalSignals ? "ON 🟢" : "OFF 🔴"}`,
        "Signal scan interval: Rotating batches (about every 20 minutes per pair)"
      ].join("\n"));
    }
    if (command === "/signals") {
      if (!(await requirePremium(env, chatId, message.from?.id ?? chatId))) return;
      const privileged = await isPrivilegedUser(env, message.from?.id);
      const signalLines = [
        "📊 TMS SENTINEL STRATEGY ENGINE", "",
        `Engine version: ${STRATEGY_VERSION}`,
        "Strategy: ICT / SMC-inspired confluence",
        "H4: Trend filter", "H1: Structure and liquidity sweep",
        "M15: Middle-candle displacement, confirmed FVG, later retest",
        `H1 sweep search: ${CONFIG.sweepLookbackH1} completed candles`,
        `H1 sweep freshness: Maximum ${CONFIG.maxSweepAgeH1} bars`,
        "M15 confirmation: Must follow completed H1 sweep",
        `Risk: 20-${CONFIG.maxStopPips} pips | TP1 minimum: ${CONFIG.minTP1Pips} pips`,
        "TP2: nearest confirmed H1 swing beyond TP1",
        "Completed candles only",
        "Automatic technical alerts: Opt-in with /signalnotify",
        "Status: Experimental",
        "No automated orders are placed."
      ];
      if (privileged) signalLines.splice(13, 0,
        "Backtest requires a fresh retest on the evaluated candle",
        "Historical trading costs: Not included",
        "History is limited to the provider's rolling candle window",
        "Backtest reports data gaps and avoids patterns across missing candles");
      return reply(env, chatId, signalLines.join("\n"));
    }
    if (command === "/status") {
      return reply(env, chatId, [
        "🟢 TMS FX SENTINEL", "", "Bot: Online",
        `Engine: ${STRATEGY_VERSION}`,
        "Market data: Biquote API", "News monitoring: Gold, seven FX pairs and BTCUSD (provider-dependent)",
        "Economic calendar: Available", "Strategy: ICT / SMC-inspired",
        "Technical analysis: Experimental", ...(await isPrivilegedUser(env, message.from?.id) ? ["Historical backtesting: Available"] : []),
        "Automatic technical alerts: User opt-in", "Automated orders: DISABLED",
        "Timezone: Nigeria (WAT)"
      ].join("\n"));
    }
    return reply(env, chatId, "Unknown command. Use /help.");
  } catch (error) {
    console.error("Command error:", errorText(error));
    try {
      return await reply(env, chatId, `⚠️ Command failed safely: ${errorText(error)}`);
    } catch (sendError) {
      console.error("Could not send command error:", errorText(sendError));
    }
    throw error;
  }
}

// --------------------------------------------------
// CLOUDFLARE WORKER
// --------------------------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/broker/headway/ingest") {
      return handleHeadwayIngest(request, env);
    }
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(`TMS FX SENTINEL ${STRATEGY_VERSION} is online.`);
    }
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({
        online: true, engine: STRATEGY_VERSION, timezone: ZONE,
        technicalAlerts: false, automatedOrders: false,
        kvAvailable: hasKV(env), timestamp: new Date().toISOString()
      });
    }
    if (request.method === "GET" && url.pathname === "/setup") {
      const key = url.searchParams.get("key");
      if (!env.SETUP_KEY || key !== env.SETUP_KEY) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Missing Telegram configuration.", { status: 500 });
      }
      try {
        const result = await telegramCall(env.TELEGRAM_BOT_TOKEN, "setWebhook", {
          url: `${url.origin}/webhook`,
          secret_token: env.TELEGRAM_WEBHOOK_SECRET,
          allowed_updates: ["message", "pre_checkout_query"]
        });
        return jsonResponse(result);
      } catch (error) {
        return new Response(errorText(error), { status: 502 });
      }
    }
    if (request.method === "POST" && url.pathname === "/webhook") {
      if (!env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Webhook secret not configured.", { status: 503 });
      }
      const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (secret !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      let update;
      try { update = await request.json(); }
      catch { return new Response("Invalid JSON", { status: 400 }); }
      if (!update || typeof update !== "object") {
        return new Response("Invalid update", { status: 400 });
      }
      try {
        if (await isUpdateProcessed(env, update.update_id)) {
          return new Response("Duplicate update ignored.");
        }
      } catch (error) {
        console.error("Update deduplication read failed:", errorText(error));
      }
      try {
        await handleCommand(env, update);
      } catch (error) {
        console.error("Webhook command processing failed:", errorText(error));
        return new Response("Command processing failed; Telegram may retry.", { status: 500 });
      }
      try {
        await markUpdateProcessed(env, update.update_id);
      } catch (error) {
        console.error("Update deduplication write failed:", errorText(error));
      }
      return new Response("OK");
    }
    return new Response("Not found", { status: 404 });
  },

  async queue(batch, env) {
    return processBacktestQueue(batch, env);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([
      runScheduled(env).catch(error => console.error("Scheduled worker failure:", errorText(error))),
      recoverBacktestJobs(env).catch(error => console.error("Backtest recovery failure:", errorText(error)))
    ]));
  }
};
