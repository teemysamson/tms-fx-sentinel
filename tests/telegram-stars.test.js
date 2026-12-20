import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

class MemoryKV {
  constructor(initial = {}) {
    this.values = new Map(Object.entries(initial));
  }
  async get(key) { return this.values.has(key) ? this.values.get(key) : null; }
  async put(key, value) { this.values.set(key, String(value)); }
  async delete(key) { this.values.delete(key); }
  async list({ prefix = "", limit = 1000 } = {}) {
    const keys = [...this.values.keys()]
      .filter(key => key.startsWith(prefix))
      .slice(0, limit)
      .map(name => ({ name }));
    return { keys, list_complete: true };
  }
}

function makeEnv(kv) {
  return {
    ALERTS: kv,
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret"
  };
}

async function sendUpdate(env, update) {
  return worker.fetch(new Request("https://worker.test/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": "test-webhook-secret"
    },
    body: JSON.stringify(update)
  }), env);
}

test("pre-checkout approves only the matching Stars order, payer, and amount", async () => {
  const payload = "tmsstars:weekly:order-1";
  const kv = new MemoryKV({
    [`stars:order:${payload}`]: JSON.stringify({
      payload, plan: "weekly", stars: 400, days: 7,
      chatId: "77", telegramUserId: "77", status: "pending"
    })
  });
  const env = makeEnv(kv);
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    return Response.json({ ok: true, result: true });
  };
  try {
    const response = await sendUpdate(env, {
      update_id: 1,
      pre_checkout_query: {
        id: "checkout-1", from: { id: 77 }, currency: "XTR",
        total_amount: 400, invoice_payload: payload
      }
    });
    assert.equal(response.status, 200);
    const answer = calls.find(call => call.url.includes("answerPreCheckoutQuery"));
    assert.equal(answer.body.ok, true);
    assert.equal(answer.body.pre_checkout_query_id, "checkout-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("successful Stars payment activates the matching seven-day subscription", async () => {
  const payload = "tmsstars:weekly:order-2";
  const kv = new MemoryKV({
    [`stars:order:${payload}`]: JSON.stringify({
      payload, plan: "weekly", stars: 400, days: 7,
      chatId: "88", telegramUserId: "88", status: "pending"
    })
  });
  const env = makeEnv(kv);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ok: true, result: true });
  try {
    const before = Date.now();
    const response = await sendUpdate(env, {
      update_id: 2,
      message: {
        message_id: 10,
        chat: { id: 88, type: "private" },
        from: { id: 88 },
        successful_payment: {
          currency: "XTR",
          total_amount: 400,
          invoice_payload: payload,
          telegram_payment_charge_id: "charge-weekly-1",
          provider_payment_charge_id: ""
        }
      }
    });
    assert.equal(response.status, 200);
    const user = JSON.parse(await kv.get("user:88"));
    assert.equal(user.subscription.status, "active");
    assert.equal(user.subscription.plan, "weekly");
    const expiry = Date.parse(user.subscription.expiresAt);
    assert.ok(expiry >= before + 7 * 86400000 - 5000);
    assert.ok(expiry <= Date.now() + 7 * 86400000 + 5000);
    assert.ok(await kv.get("stars:charge:charge-weekly-1"));
    const order = JSON.parse(await kv.get(`stars:order:${payload}`));
    assert.equal(order.status, "paid");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
