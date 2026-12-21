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


test("refund command is owner-only and recalculates premium access after Telegram confirms the refund", async () => {
  const chargeId = "charge-refund-1";
  const paidAt = new Date(Date.now() - 60_000).toISOString();
  const expiresAt = new Date(Date.now() + 6 * 86400000).toISOString();
  const kv = new MemoryKV({
    [`stars:charge:${chargeId}`]: JSON.stringify({
      telegramPaymentChargeId: chargeId, telegramUserId: "88",
      chatId: "88", plan: "weekly", stars: 400, days: 7,
      paidAt, expiresAt, status: "paid"
    }),
    "user:88": JSON.stringify({
      chatId: "88",
      subscription: { plan: "weekly", status: "active", startedAt: paidAt, expiresAt, lastChargeId: chargeId }
    })
  });
  const env = makeEnv(kv);
  env.ADMIN_CHAT_ID = "999";
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    return Response.json({ ok: true, result: true });
  };
  try {
    const denied = await sendUpdate(env, {
      update_id: 3,
      message: { chat: { id: 88, type: "private" }, from: { id: 88 }, text: `/refund 88 ${chargeId}` }
    });
    assert.equal(denied.status, 200);
    assert.equal(calls.some(call => call.url.includes("refundStarPayment")), false);

    const approved = await sendUpdate(env, {
      update_id: 4,
      message: { chat: { id: 999, type: "private" }, from: { id: 999 }, text: `/refund 88 ${chargeId}` }
    });
    assert.equal(approved.status, 200);
    const refundCall = calls.find(call => call.url.includes("refundStarPayment"));
    assert.equal(refundCall.body.user_id, 88);
    assert.equal(refundCall.body.telegram_payment_charge_id, chargeId);
    const charge = JSON.parse(await kv.get(`stars:charge:${chargeId}`));
    assert.equal(charge.status, "refunded");
    const user = JSON.parse(await kv.get("user:88"));
    assert.equal(user.subscription, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("pre-checkout rejects wrong payer, currency, and amount", async () => {
  const payload = "tmsstars:monthly:order-invalid";
  const kv = new MemoryKV({
    [`stars:order:${payload}`]: JSON.stringify({
      payload, plan: "monthly", stars: 1250, days: 30,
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
    for (const [id, from, currency, amount] of [
      ["wrong-user", 78, "XTR", 1250],
      ["wrong-currency", 77, "USD", 1250],
      ["wrong-amount", 77, "XTR", 1200]
    ]) {
      await sendUpdate(env, {
        update_id: 10 + calls.length,
        pre_checkout_query: {
          id, from: { id: from }, currency,
          total_amount: amount, invoice_payload: payload
        }
      });
      const answer = calls.filter(call => call.url.includes("answerPreCheckoutQuery")).at(-1);
      assert.equal(answer.body.ok, false);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("monthly Stars payment activates thirty days and duplicate charge updates do not extend twice", async () => {
  const payload = "tmsstars:monthly:order-monthly";
  const kv = new MemoryKV({
    [`stars:order:${payload}`]: JSON.stringify({
      payload, plan: "monthly", stars: 1250, days: 30,
      chatId: "66", telegramUserId: "66", status: "pending"
    })
  });
  const env = makeEnv(kv);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ok: true, result: true });
  try {
    const paidAt = Math.floor(Date.now() / 1000);
    const update = {
      message: {
        date: paidAt,
        chat: { id: 66, type: "private" },
        from: { id: 66 },
        successful_payment: {
          currency: "XTR", total_amount: 1250,
          invoice_payload: payload,
          telegram_payment_charge_id: "charge-monthly-1",
          provider_payment_charge_id: ""
        }
      }
    };
    await sendUpdate(env, { update_id: 20, ...update });
    const firstUser = JSON.parse(await kv.get("user:66"));
    const firstExpiry = Date.parse(firstUser.subscription.expiresAt);
    assert.ok(firstExpiry >= paidAt * 1000 + 30 * 86400000 - 5000);
    assert.ok(firstExpiry <= paidAt * 1000 + 30 * 86400000 + 5000);

    await sendUpdate(env, { update_id: 21, ...update });
    const secondUser = JSON.parse(await kv.get("user:66"));
    assert.equal(Date.parse(secondUser.subscription.expiresAt), firstExpiry);
    const charge = JSON.parse(await kv.get("stars:charge:charge-monthly-1"));
    assert.equal(charge.days, 30);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
