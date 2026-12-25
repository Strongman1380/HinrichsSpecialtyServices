import { describe, expect, it, vi } from "vitest";
import checkout from "../../HSP CRM/functions/handlers/invoice-checkout.js";

const { assertStripeMutation, inspectCheckout, stripeClient, updateCheckout, verifyStripePayment, verifyStripeRefund } = checkout;
const env = { INVOICE_PAYMENT_ORIGIN: "https://hsp-crm.web.app" };
const invoiceId = "sample-invoice";
const invoice = {
  accountingVersion: 2, balanceDue: 52.5, status: "sent", invoiceNumber: "INV-1000",
  contactId: "sample-contact",
  paymentOptions: { methods: [{ id: "stripe" }] },
};
const invoicePath = `invoices/${invoiceId}`;
const sessionPath = `_invoiceStripeSessions/${invoiceId}`;
const contactPath = `contacts/${invoice.contactId}`;

function response() {
  return {
    headers: {},
    set(name, value) {
      if (typeof name === "object") Object.assign(this.headers, name);
      else this.headers[name] = value;
      return this;
    },
    status(code) { this.code = code; return this; },
    type() { return this; },
    send(html) { this.html = html; return this; },
  };
}

function firestore() {
  const values = new Map([[invoicePath, invoice], [contactPath, { archivedAt: null }]]);
  const snap = path => ({ data: () => structuredClone(values.get(path)) });
  const makeRef = path => ({ path, get: async () => snap(path) });
  const tx = {
    get: async ({ path }) => snap(path),
    set: ({ path }, patch) => values.set(path, structuredClone(patch)),
    update: ({ path }, patch) => values.set(path, { ...values.get(path), ...patch }),
  };
  return {
    values, collection: path => ({ doc: id => makeRef(`${path}/${id}`) }),
    runTransaction: async operation => operation(tx),
  };
}

function provider() {
  const sessions = new Map();
  const attempts = new Map();
  const pay = id => {
    const session = sessions.get(id);
    Object.assign(session, { status: "complete", payment_status: "paid", url: null });
  };
  return {
    sessions, attempts, pay, liveMode: false,
    create: vi.fn(async (id, attempt) => {
      if (!attempts.has(attempt.id)) {
        const session = {
          id: `cs_test_Session${sessions.size + 1}`, mode: "payment", status: "open", payment_status: "unpaid", livemode: false,
          amount_total: attempt.amountCents, metadata: { invoice_id: id }, currency: "usd",
        };
        session.url = `https://checkout.stripe.com/c/pay/${session.id}`;
        sessions.set(session.id, session);
        attempts.set(attempt.id, session);
      }
      return structuredClone(attempts.get(attempt.id));
    }),
    retrieve: vi.fn(async id => structuredClone(sessions.get(id))),
    expire: vi.fn(async id => {
      const session = sessions.get(id);
      if (session.status !== "open") throw new Error("Cannot expire");
      session.status = "expired";
      return structuredClone(session);
    }),
  };
}

describe("HSST invoice Stripe Checkout", () => {
  it("moves the payer token from URL fragment to a same-origin POST field without logging it in a URL", async () => {
    const res = response();
    await checkout({ method: "GET", query: {} }, res);
    expect(res.code).toBe(200);
    const page = new DOMParser().parseFromString(res.html, "text/html");
    const script = page.querySelector("script");
    expect(res.headers["Content-Security-Policy"]).toContain(`script-src 'nonce-${script.nonce}'`);
    const entry = page.querySelector("form");
    expect(entry.getAttribute("action")).toBe("/api/invoice-checkout");
    expect(entry.method).toBe("post");
    expect(entry.querySelector("[name=action]").value).toBe("preview");
    const form = { action: entry.action, elements: { token: { value: "" } }, submit: vi.fn() };
    const token = "a".repeat(43);
    const browser = { location: { hash: `#${token}` }, history: { replaceState: vi.fn() } };
    new Function("window", "document", script.textContent)(browser, { getElementById: () => form });
    expect(browser.history.replaceState).toHaveBeenCalledWith(null, "", entry.action);
    expect(form.elements.token.value).toBe(token);
    expect(form.submit).toHaveBeenCalledOnce();
    const callback = response();
    await checkout({ method: "GET", query: { return: "1" } }, callback);
    expect(callback.html).toContain("Reopen the payment link on your invoice");
    expect(callback.html).not.toContain("<form");
  });

  it("rejects query tokens and cross-origin checkout forms before loading a payment link", async () => {
    vi.stubEnv("INVOICE_PAYMENT_ORIGIN", env.INVOICE_PAYMENT_ORIGIN);
    try {
      const t = "a".repeat(43);
      const req = { method: "POST", is: type => type === "application/x-www-form-urlencoded" };
      const crossOrigin = response();
      await checkout({ ...req, headers: { origin: "https://elsewhere.example" }, body: { action: "preview", token: t } }, crossOrigin);
      expect(crossOrigin.code).toBe(403);
      const queryToken = response();
      await checkout({ ...req, headers: { origin: env.INVOICE_PAYMENT_ORIGIN }, query: { t }, body: { action: "preview" } }, queryToken);
      expect(queryToken.code).toBe(404);
    } finally { vi.unstubAllEnvs(); }
  });

  it("creates one session for the current balance and reuses it on repeat checkout", async () => {
    const db = firestore(), stripe = provider();
    const first = await updateCheckout(db, invoiceId, { stripe, env });
    expect(first).toEqual({ url: "https://checkout.stripe.com/c/pay/cs_test_Session1" });
    expect(await updateCheckout(db, invoiceId, { stripe, env })).toEqual(first);
    expect(stripe.create).toHaveBeenCalledOnce();
    expect(stripe.create).toHaveBeenCalledWith(invoiceId, expect.objectContaining({
      invoiceNumber: "INV-1000", amountCents: 5250,
      returnUrl: `${env.INVOICE_PAYMENT_ORIGIN}/api/invoice-checkout?return=1`,
    }));
    expect(db.values.get(sessionPath).leaseUntil).toBe(0);
  });

  it("reuses Stripe's idempotent attempt when provider accepted but response was lost", async () => {
    const db = firestore(), stripe = provider();
    const create = stripe.create;
    stripe.create = vi.fn(async (id, attempt) => {
      const session = await create(id, attempt);
      if (create.mock.calls.length === 1) throw new Error("Response lost");
      return session;
    });
    await expect(updateCheckout(db, invoiceId, { stripe, env })).rejects.toThrow("Response lost");
    await expect(updateCheckout(db, invoiceId, { stripe, env })).resolves.toEqual({
      url: "https://checkout.stripe.com/c/pay/cs_test_Session1",
    });
    expect(stripe.sessions.size).toBe(1);
    expect(create.mock.calls[0][1].id).toBe(create.mock.calls[1][1].id);
  });

  it("blocks ledger balance changes until an open session is retired", async () => {
    const db = firestore(), stripe = provider();
    await updateCheckout(db, invoiceId, { stripe, env });
    await expect(db.runTransaction(tx => assertStripeMutation(tx, db, invoiceId, { notes: "Updated" }, invoice))).resolves.toBeUndefined();
    const patch = { balanceDue: 32.5 };
    const update = () => db.runTransaction(tx => assertStripeMutation(tx, db, invoiceId, patch, invoice));
    await expect(update()).rejects.toThrow("Close the open Stripe checkout");
    await expect(updateCheckout(db, invoiceId, { stripe, env, retire: true })).resolves.toEqual({ status: "retired" });
    await expect(update()).resolves.toBeUndefined();
    db.values.set(invoicePath, { ...invoice, ...patch });
    await updateCheckout(db, invoiceId, { stripe, env });
    expect(stripe.sessions.get("cs_test_Session1").status).toBe("expired");
    expect(stripe.sessions.get("cs_test_Session2").amount_total).toBe(3250);
  });

  it("blocks ledger mutations while checkout owns a fresh lease before persisting its attempt", async () => {
    const db = firestore();
    db.values.set(sessionPath, { leaseUntil: Date.now() + 60_000, attempt: null });
    await expect(db.runTransaction(tx => assertStripeMutation(tx, db, invoiceId, { balanceDue: 25 }, invoice)))
      .rejects.toThrow("Stripe checkout is updating");
  });

  it("holds payments completed during expiry for checkout verification and reconciliation", async () => {
    const db = firestore(), stripe = provider();
    await updateCheckout(db, invoiceId, { stripe, env });
    const sessionId = "cs_test_Session1";
    stripe.expire.mockImplementationOnce(async id => {
      stripe.pay(id);
      throw new Error("Already complete");
    });
    await expect(updateCheckout(db, invoiceId, { stripe, env, retire: true })).rejects.toMatchObject({
      confirmedPayment: { status: "paid", sessionId, amountCents: 5250 },
    });
    await expect(inspectCheckout(db, invoiceId, stripe)).rejects.toThrow("Stripe received your payment");
    await expect(updateCheckout(db, invoiceId, { stripe, env })).rejects.toThrow("Stripe received your payment");
    expect(stripe.create).toHaveBeenCalledOnce();
    await expect(verifyStripePayment(sessionId, invoiceId, 5251, stripe)).rejects.toThrow("for this invoice and amount");
    await expect(verifyStripePayment(sessionId, invoiceId, 5250, stripe)).resolves.toMatchObject({ id: sessionId });
    await expect(db.runTransaction(tx => assertStripeMutation(tx, db, invoiceId, { balanceDue: 0 }, invoice, sessionId))).resolves.toBeUndefined();
  });

  it("only forwards validated Stripe URLs and rejects ineligible invoices", async () => {
    const db = firestore(), stripe = provider();
    db.values.set(invoicePath, { ...invoice, archivedAt: new Date() });
    await expect(updateCheckout(db, invoiceId, { stripe, env })).rejects.toThrow("unavailable");
    expect(stripe.create).not.toHaveBeenCalled();
    db.values.set(invoicePath, invoice);
    stripe.create.mockResolvedValueOnce({
      id: "cs_test_Forged", mode: "payment", status: "open", currency: "usd", amount_total: 5250, livemode: false,
      metadata: { invoice_id: invoiceId }, url: "https://checkout.stripe.com.example.com/pay",
    });
    await expect(updateCheckout(db, invoiceId, { stripe, env })).rejects.toThrow("temporarily unavailable");
  });

  it("makes checkout unavailable for invoices without an active linked contact", async () => {
    const db = firestore(), stripe = provider();
    db.values.set(invoicePath, { ...invoice, contactId: "" });
    await expect(updateCheckout(db, invoiceId, { stripe, env })).rejects.toThrow("unavailable");
    db.values.set(invoicePath, invoice);
    db.values.set(contactPath, { archivedAt: new Date() });
    await expect(inspectCheckout(db, invoiceId, stripe)).rejects.toThrow("unavailable");
    await expect(updateCheckout(db, invoiceId, { stripe, env })).rejects.toThrow("unavailable");
    expect(stripe.create).not.toHaveBeenCalled();
  });

  it("requires a completed full Stripe refund before accepting reversal", async () => {
    const db = firestore(), stripe = provider();
    await updateCheckout(db, invoiceId, { stripe, env });
    const sessionId = "cs_test_Session1";
    const charge = "ch_Example";
    stripe.pay(sessionId);
    stripe.sessions.get(sessionId).payment_intent = { latest_charge: { id: charge, amount_refunded: 5250 } };
    stripe.refunds = vi.fn().mockResolvedValue({
      has_more: false, data: [{ charge, status: "pending", amount: 5250, currency: "usd" }],
    });
    await expect(verifyStripeRefund(sessionId, invoiceId, 5250, stripe)).rejects.toThrow("full refund");
    stripe.refunds.mockResolvedValue({
      has_more: false, data: [{ charge, status: "succeeded", amount: 5250, currency: "usd" }],
    });
    await expect(verifyStripeRefund(sessionId, invoiceId, 5250, stripe)).resolves.toBeUndefined();
  });

  it("passes fixed USD and merchant-controlled invoice metadata to Stripe REST", async () => {
    const request = vi.fn(async () => ({ ok: true, json: async () => ({ status: "open" }) }));
    const stripe = stripeClient({ STRIPE_SECRET_KEY: "sk_test_fake", FUNCTIONS_EMULATOR: "true" }, request);
    await stripe.create(invoiceId, { id: "sample-uuid", amountCents: 5250, invoiceNumber: "INV-1000", returnUrl: env.INVOICE_PAYMENT_ORIGIN, expiresAt: 1900000000 });
    const [url, options] = request.mock.calls[0];
    expect(url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(options.headers["Idempotency-Key"]).toBe("hsst-invoice-sample-invoice-sample-uuid");
    expect(options.body.get("line_items[0][price_data][unit_amount]")).toBe("5250");
    expect(options.body.get("payment_intent_data[metadata][invoice_id]")).toBe(invoiceId);
    expect(() => stripeClient({ STRIPE_SECRET_KEY: "sk_live_fake", FUNCTIONS_EMULATOR: "true" }, request)).toThrow("temporarily unavailable");
    expect(() => stripeClient({ STRIPE_SECRET_KEY: "sk_test_fake" }, request)).toThrow("temporarily unavailable");
    expect(stripeClient({ STRIPE_SECRET_KEY: "rk_live_fake" }, request).liveMode).toBe(true);
  });

  it("rejects mismatched Checkout session IDs and response livemode", async () => {
    const db = firestore(), stripe = provider();
    await updateCheckout(db, invoiceId, { stripe, env });
    const sessionId = "cs_test_Session1";
    stripe.pay(sessionId);
    stripe.sessions.get(sessionId).livemode = true;
    await expect(inspectCheckout(db, invoiceId, stripe)).rejects.toThrow("temporarily unavailable");
    await expect(verifyStripePayment(sessionId, invoiceId, 5250, stripe)).rejects.toThrow("did not confirm");
    await expect(verifyStripePayment(sessionId, invoiceId, 5250, { ...stripe, liveMode: true }))
      .rejects.toThrow("does not match this payment environment");
  });
});
