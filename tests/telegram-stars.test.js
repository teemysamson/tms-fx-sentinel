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


test("customer /mytelegramid shows only their own ID and no admin setup instructions", async () => {
  const kv = new MemoryKV();
  const env = makeEnv(kv);
  env.ADMIN_CHAT_ID = "999";
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    return Response.json({ ok: true, result: true });
  };
  try {
    await sendUpdate(env, {
      update_id: 30,
      message: { chat: { id: 77, type: "private" }, from: { id: 77 }, text: "/mytelegramid" }
    });
    const sent = calls.find(call => call.url.includes("/sendMessage"));
    assert.equal(sent.body.text, "Your Telegram user ID: 77");
    assert.equal(sent.body.text.includes("ADMIN_CHAT_ID"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("owner /mytelegramid includes the admin setup instruction on a separate line", async () => {
  const env = makeEnv(new MemoryKV());
  env.ADMIN_CHAT_ID = "999";
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    return Response.json({ ok: true, result: true });
  };
  try {
    await sendUpdate(env, {
      update_id: 31,
      message: { chat: { id: 999, type: "private" }, from: { id: 999 }, text: "/mytelegramid" }
    });
    const sent = calls.find(call => call.url.includes("/sendMessage"));
    assert.deepEqual(sent.body.text.split("\n"), [
      "Your Telegram user ID: 999",
      "Use this numeric ID as ADMIN_CHAT_ID in the Worker settings."
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("customer /paysupport forwards the issue to the owner and confirms delivery", async () => {
  const env = makeEnv(new MemoryKV());
  env.ADMIN_CHAT_ID = "999";
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    return Response.json({ ok: true, result: true });
  };
  try {
    await sendUpdate(env, {
      update_id: 32,
      message: {
        chat: { id: 77, type: "private" },
        from: { id: 77, username: "test_customer" },
        text: "/paysupport My Stars payment has not activated."
      }
    });
    const messages = calls.filter(call => call.url.includes("/sendMessage")).map(call => call.body);
    assert.equal(messages.length, 2);
    const ownerMessage = messages.find(message => String(message.chat_id) === "999");
    const customerMessage = messages.find(message => String(message.chat_id) === "77");
    assert.ok(ownerMessage);
    assert.match(ownerMessage.text, /Telegram user ID: 77/);
    assert.match(ownerMessage.text, /My Stars payment has not activated\./);
    assert.match(customerMessage.text, /forwarded to the bot owner/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("customer /refund receives only the owner restriction and never a premium upsell", async () => {
  const env = makeEnv(new MemoryKV());
  env.ADMIN_CHAT_ID = "999";
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    return Response.json({ ok: true, result: true });
  };
  try {
    await sendUpdate(env, {
      update_id: 33,
      message: { chat: { id: 77, type: "private" }, from: { id: 77 }, text: "/refund" }
    });
    const messages = calls.filter(call => call.url.includes("/sendMessage")).map(call => call.body);
    assert.equal(messages.length, 1);
    assert.match(messages[0].text, /restricted to the configured bot owner/);
    assert.doesNotMatch(messages[0].text, /⭐ This is a Premium feature\./);
    assert.equal(calls.some(call => call.url.includes("refundStarPayment")), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("weekly and monthly subscription commands create correctly priced Telegram Stars invoices", async () => {
  const kv = new MemoryKV({
    "user:77": JSON.stringify({ chatId: "77", termsAcceptedAt: new Date().toISOString(), trialStartedAt: "2026-01-01T00:00:00.000Z", trialExpiresAt: "2026-01-08T00:00:00.000Z" })
  });
  const env = makeEnv(kv);
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    return Response.json({ ok: true, result: true });
  };
  try {
    for (const [updateId, plan, amount] of [[34, "weekly", 400], [35, "monthly", 1250]]) {
      await sendUpdate(env, {
        update_id: updateId,
        message: {
          chat: { id: 77, type: "private" },
          from: { id: 77 },
          text: `/subscribe ${plan}`
        }
      });
      const invoice = calls.filter(call => call.url.includes("/sendInvoice")).at(-1);
      assert.ok(invoice);
      assert.equal(invoice.body.currency, "XTR");
      assert.equal(invoice.body.provider_token, "");
      assert.equal(invoice.body.prices[0].amount, amount);
      assert.match(invoice.body.payload, new RegExp(`^tmsstars:${plan}:`));
      const order = JSON.parse(await kv.get(`stars:order:${invoice.body.payload}`));
      assert.equal(order.status, "pending");
      assert.equal(order.stars, amount);
    }
    assert.equal(calls.filter(call => call.url.includes("/sendInvoice")).length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("configured owner bypasses premium gating and receives unrestricted owner status", async () => {
  const env = makeEnv(new MemoryKV());
  env.ADMIN_CHAT_ID = "6248970819";
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    return Response.json({ ok: true, result: true });
  };
  try {
    await sendUpdate(env, {
      update_id: 40,
      message: { chat: { id: 6248970819, type: "private" }, from: { id: 6248970819 }, text: "/backtest status" }
    });
    await sendUpdate(env, {
      update_id: 41,
      message: { chat: { id: 6248970819, type: "private" }, from: { id: 6248970819 }, text: "/plans" }
    });
    await sendUpdate(env, {
      update_id: 42,
      message: { chat: { id: 6248970819, type: "private" }, from: { id: 6248970819 }, text: "/myplan" }
    });
    await sendUpdate(env, {
      update_id: 43,
      message: { chat: { id: 6248970819, type: "private" }, from: { id: 6248970819 }, text: "/subscribe weekly" }
    });
    const messages = calls.filter(call => call.url.includes("/sendMessage")).map(call => call.body.text);
    assert.ok(messages.some(text => /No recent backtest job found/.test(text)), "owner passed the premium gate and reached backtest status");
    assert.ok(messages.some(text => /OWNER ACCESS/.test(text) && /UNRESTRICTED/.test(text)), "owner plan/status shows admin access");
    assert.ok(messages.some(text => /do not need to subscribe/.test(text)), "owner is told subscription is not required");
    assert.equal(messages.some(text => /⭐ This is a Premium feature\./.test(text)), false, `Unexpected premium denial: ${JSON.stringify(messages)}`);
    assert.equal(calls.some(call => call.url.includes("/sendInvoice")), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ordinary customer must subscribe after the seven-day trial expires", async () => {
  const expiredUser = { chatId: "9245849037", trialStartedAt: "2026-01-01T00:00:00.000Z", trialExpiresAt: "2026-01-08T00:00:00.000Z" };
  const env = makeEnv(new MemoryKV({ "user:9245849037": JSON.stringify(expiredUser) }));
  env.ADMIN_CHAT_ID = "6248970819";
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    return Response.json({ ok: true, result: true });
  };
  try {
    await sendUpdate(env, {
      update_id: 44,
      message: { chat: { id: 9245849037, type: "private" }, from: { id: 9245849037 }, text: "/analyze XAUUSD" }
    });
    const messages = calls.filter(call => call.url.includes("/sendMessage")).map(call => call.body.text);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /7-day free trial has ended/);
    assert.equal(messages.some(text => /OWNER ACCESS/.test(text)), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("main owner can manage up to five sub-owners and customers cannot manage them", async () => {
  const kv = new MemoryKV();
  const env = makeEnv(kv);
  env.ADMIN_CHAT_ID = "6248970819";
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    return Response.json({ ok: true, result: true });
  };
  try {
    await sendUpdate(env, { update_id: 80, message: { chat: { id: 6248970819, type: "private" }, from: { id: 6248970819 }, text: "/subowner add 123456789" } });
    assert.deepEqual(JSON.parse(await kv.get("subowners:v1")), ["123456789"]);
    await sendUpdate(env, { update_id: 81, message: { chat: { id: 9245849037, type: "private" }, from: { id: 9245849037 }, text: "/subowner add 987654321" } });
    assert.deepEqual(JSON.parse(await kv.get("subowners:v1")), ["123456789"]);
    const texts = calls.filter(call => call.url.includes("/sendMessage")).map(call => call.body.text);
    assert.ok(texts.some(text => /Sub-owner added: 123456789/.test(text)));
    assert.ok(texts.some(text => /Only the main owner can manage sub-owners/.test(text)));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("customer gets a seven-day free trial and backtesting stays hidden and blocked", async () => {
  const kv = new MemoryKV();
  const env = makeEnv(kv);
  env.ADMIN_CHAT_ID = "6248970819";
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    return Response.json({ ok: true, result: true });
  };
  try {
    await sendUpdate(env, { update_id: 82, message: { chat: { id: 9245849037, type: "private" }, from: { id: 9245849037 }, text: "/start" } });
    const user = JSON.parse(await kv.get("user:9245849037"));
    assert.ok(Date.parse(user.trialExpiresAt) - Date.parse(user.trialStartedAt) >= 7 * 86400000 - 1000);
    await sendUpdate(env, { update_id: 83, message: { chat: { id: 9245849037, type: "private" }, from: { id: 9245849037 }, text: "/help" } });
    await sendUpdate(env, { update_id: 84, message: { chat: { id: 9245849037, type: "private" }, from: { id: 9245849037 }, text: "/backtest all" } });
    await sendUpdate(env, { update_id: 85, message: { chat: { id: 9245849037, type: "private" }, from: { id: 9245849037 }, text: "/subscribe weekly" } });
    const texts = calls.filter(call => call.url.includes("/sendMessage")).map(call => call.body.text);
    const help = texts.find(text => text.includes("CUSTOMER COMMANDS"));
    assert.ok(help);
    assert.equal(help.includes("/backtest"), false);
    assert.ok(texts.some(text => /Backtesting is an owner-only internal tool/.test(text)));
    assert.ok(texts.some(text => /7-day free trial is active/.test(text)));
    assert.equal(calls.some(call => call.url.includes("/sendInvoice")), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("sub-owner has privileged access but cannot change the sub-owner list", async () => {
  const kv = new MemoryKV({ "subowners:v1": JSON.stringify(["123456789"]) });
  const env = makeEnv(kv);
  env.ADMIN_CHAT_ID = "6248970819";
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    return Response.json({ ok: true, result: true });
  };
  try {
    await sendUpdate(env, { update_id: 86, message: { chat: { id: 123456789, type: "private" }, from: { id: 123456789 }, text: "/help" } });
    await sendUpdate(env, { update_id: 87, message: { chat: { id: 123456789, type: "private" }, from: { id: 123456789 }, text: "/backtest status" } });
    await sendUpdate(env, { update_id: 88, message: { chat: { id: 123456789, type: "private" }, from: { id: 123456789 }, text: "/history" } });
    await sendUpdate(env, { update_id: 89, message: { chat: { id: 123456789, type: "private" }, from: { id: 123456789 }, text: "/subowner add 222222222" } });
    assert.deepEqual(JSON.parse(await kv.get("subowners:v1")), ["123456789"]);
    const texts = calls.filter(call => call.url.includes("/sendMessage")).map(call => call.body.text);
    const help = texts.find(text => text.includes("CUSTOMER COMMANDS"));
    assert.ok(help);
    assert.equal(help.includes("/backtest"), false);
    assert.equal(help.includes("/history"), false);
    assert.ok(texts.some(text => /owner-only internal tool/.test(text)));
    assert.ok(texts.some(text => /restricted to the main owner/.test(text)));
    assert.ok(texts.some(text => /Only the main owner can manage sub-owners/.test(text)));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("seven-day trial starts on the customer's first command even when they skip /start", async () => {
  const kv = new MemoryKV();
  const env = makeEnv(kv);
  env.ADMIN_CHAT_ID = "6248970819";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("/sendMessage")) return Response.json({ ok: true, result: true });
    return Response.json({ ok: true, result: true });
  };
  try {
    await sendUpdate(env, {
      update_id: 90,
      message: { chat: { id: 555111222, type: "private" }, from: { id: 555111222 }, text: "/help" }
    });
    const user = JSON.parse(await kv.get("user:555111222"));
    assert.ok(Date.parse(user.trialStartedAt));
    assert.equal(Date.parse(user.trialExpiresAt) - Date.parse(user.trialStartedAt), 7 * 86400000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
