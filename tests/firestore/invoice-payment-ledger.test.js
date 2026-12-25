import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const admin = require("../../HSP CRM/functions/node_modules/firebase-admin");
const { execute } = require("../../HSP CRM/functions/handlers/finance");
const { execute: paymentSettings } = require("../../HSP CRM/functions/handlers/invoice-payment-settings");
const { inspectCheckout } = require("../../HSP CRM/functions/handlers/invoice-checkout");
const { hashToken, tokenPattern } = require("../../HSP CRM/functions/handlers/invoice-pay-link");
const user = { uid: "invoice-payment-test-admin" };
let app;
let db;

beforeAll(() => {
  if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "")) {
    throw new Error("Local Firestore emulator required.");
  }
  app = admin.initializeApp({ projectId: "hsp-crm-payment-ledger-test" }, "invoice-payment-test");
  db = app.firestore();
});

afterAll(async () => {
  await db?.terminate();
  await app?.delete();
});

it("records only one verified Stripe receipt and preserves its original accounting identity", async () => {
  const contactId = randomUUID();
  await db.collection("contacts").doc(contactId).set({ firstName: "Sample", lastName: "Client" });
  const request = (action, data, fields) => ({ action, data, requestId: randomUUID(), ...fields });
  const invoice = await execute(db, user, request("invoice.save", {
    invoiceNumber: `SAMPLE-${contactId}`,
    clientName: "Sample Client",
    contactId,
    issueDate: "2026-12-01",
    dueDate: "2026-12-15",
    status: "sent",
    items: [{ description: "Sample service", qty: 1, rate: 140 }],
  }));
  const invoiceDoc = db.collection("invoices").doc(invoice.id);
  expect((await invoiceDoc.get()).data()).toMatchObject({ paymentOptionsVersion: 1, balanceDue: 140 });

  const origin = "https://payments.example.test";
  const { settings } = await paymentSettings(db, user, { action: "get" }, origin);
  const methods = settings.methods.map(method => method.id === "stripe"
    ? { ...method, enabled: true, verified: true, invoice: true }
    : method);
  await paymentSettings(db, user, {
    action: "save", requestId: randomUUID(), data: { methods, preferred: "stripe" }, expectedVersion: settings.version,
  }, origin);
  const prepared = await paymentSettings(db, user, { action: "prepare", id: invoice.id }, origin);
  const url = new URL(prepared.paymentOptions.methods.find(method => method.id === "stripe").url);
  const token = url.hash.slice(1);
  expect(url.origin).toBe(origin);
  expect(url.search).toBe("");
  expect(token).toMatch(tokenPattern);
  const linked = (await db.collection("_invoicePayLinks").doc(hashToken(token)).get()).data();
  expect(linked.invoiceId).toBe(invoice.id);
  const offlineProvider = { retrieve: vi.fn() };
  await expect(inspectCheckout(db, linked.invoiceId, offlineProvider)).resolves.toMatchObject({ balanceDue: 140 });
  expect(offlineProvider.retrieve).not.toHaveBeenCalled();
  const issued = (await invoiceDoc.get()).data();
  await expect(execute(db, user, request("invoice.save", { ...issued, clientEmail: "different@example.test" }, {
    id: invoice.id, expectedVersion: issued.version,
  }))).rejects.toThrow("Issue a new invoice to change the recipient");

  const reference = `cs_test_${contactId.replaceAll("-", "")}`;
  const payment = {
    contactId, invoiceId: invoice.id, method: "stripe", status: "received",
    amount: 100, paymentDate: "2026-12-07", reference,
  };
  const invalid = vi.fn(async () => { throw new Error("Stripe payment is unconfirmed."); });
  await expect(execute(db, user, request("payment.save", payment), invalid)).rejects.toThrow("unconfirmed");
  expect((await invoiceDoc.get()).data().balanceDue).toBe(140);

  await db.collection("contacts").doc(contactId).update({ archivedAt: 1 });
  const verify = vi.fn(async () => {});
  const firstRequest = request("payment.save", payment);
  const accepted = await execute(db, user, firstRequest, verify);
  expect(verify).toHaveBeenCalledWith(reference, invoice.id, 10000);
  await expect(execute(db, user, firstRequest, invalid)).resolves.toEqual(accepted);
  await expect(execute(db, user, request("payment.save", payment), verify)).rejects.toThrow("already recorded");
  await expect(execute(db, user, request("payment.save", { ...payment, amount: 110 }, {
    id: accepted.id, expectedVersion: accepted.version,
  }), verify)).rejects.toThrow("original method, client, invoice, amount, and reference");
  expect((await invoiceDoc.get()).data()).toMatchObject({ balanceDue: 40, amountPaid: 100, status: "partially_paid" });

  const reverse = request("payment.save", { ...payment, status: "reversed", correctionReason: "Verified full refund" }, {
    id: accepted.id, expectedVersion: accepted.version,
  });
  const unconfirmedRefund = vi.fn(async () => { throw new Error("Stripe refund is unconfirmed."); });
  await expect(execute(db, user, reverse, verify, unconfirmedRefund)).rejects.toThrow("refund is unconfirmed");
  expect((await invoiceDoc.get()).data().balanceDue).toBe(40);
  const verifyRefund = vi.fn(async () => {});
  const reversed = await execute(db, user, reverse, verify, verifyRefund);
  expect(verifyRefund).toHaveBeenCalledWith(reference, invoice.id, 10000);
  expect((await invoiceDoc.get()).data()).toMatchObject({ balanceDue: 140, amountPaid: 0 });
  await expect(execute(db, user, request("payment.save", payment, {
    id: accepted.id, expectedVersion: reversed.version,
  }), verify)).rejects.toThrow("cannot be restored");
});
