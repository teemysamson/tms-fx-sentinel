const ALLOWED_SYMBOLS = new Set([
  "XAUUSD", "EURUSD", "GBPUSD", "USDJPY",
  "USDCHF", "USDCAD", "AUDUSD", "NZDUSD"
]);

const MAX_BODY_BYTES = 64 * 1024;
const MAX_DEALS_PER_BATCH = 50;
const MAX_CLOCK_SKEW_SECONDS = 300;

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

function parseTime(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== "string" || !value.trim()) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function finiteMoney(value, field, dealId) {
  if (value == null) return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || Math.abs(number) > 10000000) {
    throw new Error(`Invalid ${field} for deal ${dealId}.`);
  }
  return number;
}

function validateDeal(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Each deal must be an object.");
  }

  const dealId = String(input.dealId || "").trim();
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(dealId)) {
    throw new Error("Each deal needs a valid broker dealId.");
  }

  const symbol = String(input.symbol || "").trim().toUpperCase();
  if (!ALLOWED_SYMBOLS.has(symbol)) {
    throw new Error(`Unsupported symbol for deal ${dealId}.`);
  }

  const side = String(input.side || "").trim().toUpperCase();
  if (side !== "BUY" && side !== "SELL") {
    throw new Error(`Invalid side for deal ${dealId}.`);
  }

  const status = String(input.status || "").trim().toUpperCase();
  if (status !== "CLOSED") {
    throw new Error(`Only CLOSED deals are accepted (${dealId}).`);
  }

  const volume = Number(input.volume);
  const entryPrice = Number(input.entryPrice);
  const exitPrice = Number(input.exitPrice);
  const openedAt = parseTime(input.openedAt);
  const closedAt = parseTime(input.closedAt);

  if (!Number.isFinite(volume) || volume <= 0 || volume > 1000) {
    throw new Error(`Invalid volume for deal ${dealId}.`);
  }
  if (!Number.isFinite(entryPrice) || entryPrice <= 0 ||
      !Number.isFinite(exitPrice) || exitPrice <= 0) {
    throw new Error(`Invalid entry/exit price for deal ${dealId}.`);
  }
  if (!openedAt || !closedAt || closedAt <= openedAt ||
      closedAt > Date.now() + 5 * 60 * 1000) {
    throw new Error(`Invalid open/close timestamps for deal ${dealId}.`);
  }

  const profit = finiteMoney(input.profit, "profit", dealId);
  const commission = finiteMoney(input.commission, "commission", dealId);
  const swap = finiteMoney(input.swap, "swap", dealId);
  const fee = finiteMoney(input.fee, "fee", dealId);
  const currency = String(input.currency || "").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new Error(`Invalid account currency for deal ${dealId}.`);
  }

  return {
    schemaVersion: 1,
    broker: "HEADWAY",
    platform: "MT5",
    accountAlias: "HEADWAY_REAL",
    dealId,
    symbol,
    side,
    status: "CLOSED",
    volume,
    entryPrice,
    exitPrice,
    openedAt: new Date(openedAt).toISOString(),
    closedAt: new Date(closedAt).toISOString(),
    profit,
    commission,
    swap,
    fee,
    netProfit: profit + commission + swap + fee,
    currency,
    ingestedAt: new Date().toISOString(),
    recordType: "BROKER_REPORTED"
  };
}

function decodeHex(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

async function verifyRequest(rawBody, request, secret) {
  const timestampText = request.headers.get("X-TMS-Timestamp") || "";
  const timestamp = Number(timestampText);
  const signature = decodeHex(request.headers.get("X-TMS-Signature") || "");

  if (!/^\d{10}$/.test(timestampText) || !Number.isInteger(timestamp) ||
      Math.abs(Math.floor(Date.now() / 1000) - timestamp) > MAX_CLOCK_SKEW_SECONDS ||
      !signature) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const signedPayload = new TextEncoder().encode(`${timestampText}.${rawBody}`);
  return crypto.subtle.verify("HMAC", key, signature, signedPayload);
}

export async function handleHeadwayIngest(request, env) {
  if (request.method !== "POST") return response({ error: "Method not allowed." }, 405);
  if (!env.HEADWAY_INGEST_SECRET || env.HEADWAY_INGEST_SECRET.length < 32) {
    return response({ error: "Headway ingestion is not configured." }, 503);
  }
  if (!env.ALERTS) return response({ error: "Storage is unavailable." }, 503);

  const declaredLength = Number(request.headers.get("Content-Length") || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    return response({ error: "Request body is too large." }, 413);
  }

  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
    return response({ error: "Request body is too large." }, 413);
  }

  let authenticated = false;
  try {
    authenticated = await verifyRequest(rawBody, request, env.HEADWAY_INGEST_SECRET);
  } catch (error) {
    console.error("Headway signature verification failed:", String(error?.message || error));
  }
  if (!authenticated) return response({ error: "Unauthorized." }, 401);

  let payload;
  try { payload = JSON.parse(rawBody); }
  catch { return response({ error: "Invalid JSON." }, 400); }

  if (payload?.version !== 1 || payload?.broker !== "HEADWAY" ||
      payload?.platform !== "MT5" || !Array.isArray(payload.deals) ||
      payload.deals.length < 1 || payload.deals.length > MAX_DEALS_PER_BATCH) {
    return response({
      error: "Expected version 1 HEADWAY MT5 payload with 1–50 deals."
    }, 400);
  }

  let deals;
  try {
    deals = payload.deals.map(validateDeal);
    const ids = deals.map(deal => deal.dealId);
    if (new Set(ids).size !== ids.length) {
      return response({ error: "Duplicate dealId values within the batch." }, 400);
    }
  } catch (error) {
    return response({ error: String(error?.message || error) }, 400);
  }

  const keys = deals.map(deal => `broker:headway:deal:v1:${deal.dealId}`);
  const existingValues = await Promise.all(keys.map(key => env.ALERTS.get(key)));
  for (let i = 0; i < deals.length; i++) {
    if (!existingValues[i]) continue;
    let existing;
    try { existing = JSON.parse(existingValues[i]); } catch {}
    const fieldsToMatch = [
      "dealId", "symbol", "side", "volume", "entryPrice", "exitPrice",
      "openedAt", "closedAt", "profit", "commission", "swap", "fee",
      "netProfit", "currency"
    ];
    const sameRecord = existing && fieldsToMatch.every(
      field => existing[field] === deals[i][field]
    );
    if (!sameRecord) {
      return response({
        error: `Deal ID collision: ${deals[i].dealId}. Existing record was not changed.`
      }, 409);
    }
  }

  let stored = 0;
  let duplicates = 0;
  for (let i = 0; i < deals.length; i++) {
    if (existingValues[i]) {
      duplicates++;
      continue;
    }
    await env.ALERTS.put(keys[i], JSON.stringify(deals[i]), {
      expirationTtl: 60 * 60 * 24 * 365
    });
    stored++;
  }

  return response({
    ok: true,
    broker: "HEADWAY",
    platform: "MT5",
    accountAlias: "HEADWAY_REAL",
    stored,
    duplicates,
    accepted: deals.length,
    note: "Records are broker-reported imports, not independently audited broker confirmations."
  }, 202);
}
