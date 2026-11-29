import { createHmac } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PaiementStatut as P, CommandeStatut as S } from "@prisma/client";

import {
  createPaymentClient,
  PaymentError,
  verifyWebhookSignature,
  type PaymentClient,
  type PaymentTransaction,
} from "@/lib/payments/gateway";
import { confirmPayment, initializePayment, processWebhook, toKobo } from "@/lib/services/paymentService";
import { orderAt, world } from "./flow";
import { db, resetDb } from "./helpers";

const SECRET = "whsec_not_a_real_secret";
const API_KEY = "bbp_not_a_real_key";
const BASE = "https://pay.test";

/** A stand-in for the payments platform that records what it was asked and answers as the test says. */
function fakePlatform(answer: Partial<PaymentTransaction> = {}) {
  const calls = { initialize: [] as unknown[], verify: [] as string[] };
  const client: PaymentClient = {
    async initialize(args) {
      calls.initialize.push(args);
      return { authorizationUrl: `https://pay.test/checkout/${args.reference}`, reference: args.reference };
    },
    async verify(reference) {
      calls.verify.push(reference);
      return { status: "success", reference, amount: 0, currency: "NGN", channel: "card", paidAt: "2026-10-28T12:00:00.000Z", ...answer };
    },
  };
  return { client, calls };
}

async function unpaidOrder() {
  const w = await world();
  const orderId = await orderAt(w.client, w.admin);
  const order = await db.commande.findUniqueOrThrow({ where: { id: orderId }, include: { paiement: true } });
  return { ...w, order, orderId };
}

beforeEach(resetDb);
afterAll(() => db.$disconnect());

describe("a new order", () => {
  it("is awaiting payment, not paid", async () => {
    const { order } = await unpaidOrder();
    expect(order.paiement?.statut).toBe(P.EN_COURS);
    expect(order.paiement?.reference).toBeNull();
  });
});

describe("amounts", () => {
  it("converts naira to kobo exactly", () => {
    expect(toKobo(9500)).toBe(950000);
    expect(toKobo("12500.50")).toBe(1250050);
    expect(toKobo(0.1 + 0.2)).toBe(30); // no floating-point drift
  });
});

describe("the payments client", () => {
  const reply = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
  const make = (f: unknown) => createPaymentClient(API_KEY, BASE, f as unknown as typeof fetch);

  it("creates a checkout in naira with the amount in kobo, our reference and the platform key as bearer token", async () => {
    const f = reply({ id: "chk_1", reference: "R1", status: "pending", url: "https://pay.test/checkout/chk_1" }, 201);
    const out = await make(f).initialize({
      email: "ada@shop.test", amountKobo: 950000, reference: "R1", callbackUrl: "https://shop.test/payment/callback", metadata: { orderId: "o1" },
    });
    expect(out).toEqual({ authorizationUrl: "https://pay.test/checkout/chk_1", reference: "R1" });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/v1/checkouts`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${API_KEY}`);
    expect(JSON.parse(init.body as string)).toMatchObject({
      email: "ada@shop.test", amount: 950000, currency: "NGN", reference: "R1", return_url: "https://shop.test/payment/callback", metadata: { orderId: "o1" },
    });
  });

  it("reads a checkout back by our reference and maps its status", async () => {
    const paid = reply({ status: "paid", reference: "R 1", amount: 950000, currency: "NGN", channel: "bank_transfer", paid_at: "2026-10-28T10:00:00Z" });
    expect(await make(paid).verify("R 1")).toEqual({ status: "success", reference: "R 1", amount: 950000, currency: "NGN", channel: "bank_transfer", paidAt: "2026-10-28T10:00:00Z" });
    expect((paid.mock.calls[0] as unknown as [string])[0]).toBe(`${BASE}/api/v1/checkouts?reference=R%201`);
    const waiting = reply({ status: "pending", reference: "R1", amount: 1, currency: "NGN" });
    expect((await make(waiting).verify("R1")).status).toBe("pending");
    expect((await make(reply({ error: {} }, 404)).verify("R1")).status).toBe("pending");
  });

  it("turns every failure into a safe error that never contains the key", async () => {
    const bad = [
      reply({ error: { message: "Invalid key" } }, 401),
      reply({ url: "http://insecure.example/x" }, 201),
      vi.fn(async () => { throw new Error(`network down ${API_KEY}`); }),
    ];
    for (const f of bad) {
      const err = await make(f).initialize({ email: "a@b.co", amountKobo: 100, reference: "R", callbackUrl: "https://x.test" }).catch((e) => e);
      expect(err).toBeInstanceOf(PaymentError);
      expect(err.code).toBe("GATEWAY_ERROR");
      expect(err.message).not.toContain(API_KEY);
    }
    const verifyErr = await make(reply({}, 500)).verify("R").catch((e) => e);
    expect(verifyErr.code).toBe("GATEWAY_ERROR");
  });
});

/** The platform's signature: "t=<seconds>,v1=<hmac-sha256 of t.body>". */
const sign = (body: string, key = SECRET, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${createHmac("sha256", key).update(`${t}.${body}`).digest("hex")}`;

describe("webhook signatures", () => {
  const body = JSON.stringify({ type: "checkout.paid", data: { checkout: { reference: "R1" } } });

  it("accepts only a signature made with the secret over the timestamp and the exact body", () => {
    expect(verifyWebhookSignature(body, sign(body), SECRET)).toBe(true);
    expect(verifyWebhookSignature(body + " ", sign(body), SECRET)).toBe(false); // body changed
    expect(verifyWebhookSignature(body, sign(body, "another-secret"), SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, null, SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, "short", SECRET)).toBe(false);
  });

  it("refuses old timestamps (replay) and accepts any matching signature in the header", () => {
    const old = Math.floor(Date.now() / 1000) - 3600;
    expect(verifyWebhookSignature(body, sign(body, SECRET, old), SECRET)).toBe(false);
    const good = sign(body);
    expect(verifyWebhookSignature(body, `${good.split(",")[0]},v1=deadbeef,${good.split(",")[1]}`, SECRET)).toBe(true);
  });
});

describe("starting a payment", () => {
  it("sends the platform the order's own total in kobo, to the customer's email, and remembers the reference", async () => {
    const { order, orderId } = await unpaidOrder();
    const { client, calls } = fakePlatform();

    const out = await initializePayment(db, client, { orderId, userId: order.clientId!, email: "ada@shop.test", callbackUrl: "https://shop.test/payment/callback" });
    const sent = calls.initialize[0] as { amountKobo: number; email: string; callbackUrl: string; metadata: { orderId: string } };
    expect(sent.amountKobo).toBe(toKobo(order.montant));
    expect(sent.email).toBe("ada@shop.test");
    expect(sent.callbackUrl).toBe("https://shop.test/payment/callback");
    expect(sent.metadata.orderId).toBe(orderId);
    expect(out.authorizationUrl).toContain(out.reference);
    expect((await db.paiementCommande.findUniqueOrThrow({ where: { commandeId: orderId } })).reference).toBe(out.reference);
  });

  it("uses a new reference for every attempt", async () => {
    const { orderId, order } = await unpaidOrder();
    const { client } = fakePlatform();
    const args = { orderId, userId: order.clientId!, email: "a@b.co", callbackUrl: "https://x.test/cb" };
    const first = await initializePayment(db, client, args);
    const second = await initializePayment(db, client, args);
    expect(second.reference).not.toBe(first.reference);
  });

  it("is only for the order's owner, and only while the order is open and unpaid", async () => {
    const { orderId, order, admin, driver } = await unpaidOrder();
    const { client } = fakePlatform();
    const base = { orderId, email: "a@b.co", callbackUrl: "https://x.test/cb" };

    await expect(initializePayment(db, client, { ...base, userId: driver.id })).rejects.toMatchObject({ code: "ORDER_NOT_FOUND" });
    await expect(initializePayment(db, client, { ...base, userId: order.clientId!, orderId: "nope" })).rejects.toMatchObject({ code: "ORDER_NOT_FOUND" });

    await db.paiementCommande.update({ where: { commandeId: orderId }, data: { statut: P.VALIDE } });
    await expect(initializePayment(db, client, { ...base, userId: order.clientId! })).rejects.toMatchObject({ code: "ALREADY_PAID" });

    await db.paiementCommande.update({ where: { commandeId: orderId }, data: { statut: P.EN_COURS } });
    await db.commande.update({ where: { id: orderId }, data: { statut: S.ANNULEE } });
    await expect(initializePayment(db, client, { ...base, userId: order.clientId! })).rejects.toMatchObject({ code: "ORDER_CANCELLED" });
    void admin;
  });
});

describe("confirming a payment", () => {
  async function started() {
    const u = await unpaidOrder();
    const { client } = fakePlatform();
    const { reference } = await initializePayment(db, client, { orderId: u.orderId, userId: u.order.clientId!, email: "a@b.co", callbackUrl: "https://x.test/cb" });
    return { ...u, reference };
  }

  it("marks the order paid when the platform says the right amount arrived", async () => {
    const { reference, order, orderId } = await started();
    const { client } = fakePlatform({ amount: toKobo(order.montant), channel: "bank_transfer" });

    expect(await confirmPayment(db, client, { reference, userId: order.clientId! })).toEqual({ status: "paid", alreadyPaid: false, orderId });
    const payment = await db.paiementCommande.findUniqueOrThrow({ where: { commandeId: orderId } });
    expect(payment).toMatchObject({ statut: P.VALIDE, canal: "bank_transfer" });
    expect(payment.datePaiement).toBeInstanceOf(Date);
    // the customer is told, and the order's history records it
    const note = await db.notification.findFirstOrThrow({ where: { userId: order.clientId!, type: "PAIEMENT" } });
    expect(note.text).toContain(orderId.slice(-8));
    expect(await db.historiqueStatutCommande.count({ where: { commandeId: orderId, note: { contains: "Payment received" } } })).toBe(1);
  });

  it("is safe to repeat: the order is marked paid and the customer told only once", async () => {
    const { reference, order, orderId } = await started();
    const { client, calls } = fakePlatform({ amount: toKobo(order.montant) });

    await confirmPayment(db, client, { reference, userId: order.clientId! });
    const again = await confirmPayment(db, client, { reference, userId: order.clientId! });
    expect(again).toMatchObject({ status: "paid", alreadyPaid: true });
    expect(calls.verify).toHaveLength(1); // the second call did not even ask the platform
    expect(await db.notification.count({ where: { userId: order.clientId!, type: "PAIEMENT" } })).toBe(1);
    expect(await db.historiqueStatutCommande.count({ where: { commandeId: orderId, note: { contains: "Payment received" } } })).toBe(1);
  });

  it("does not mark an order paid if the amount or currency is wrong", async () => {
    const { reference, order, orderId } = await started();
    for (const wrong of [{ amount: toKobo(order.montant) - 1 }, { amount: 1 }, { amount: toKobo(order.montant), currency: "USD" }]) {
      const { client } = fakePlatform(wrong);
      expect(await confirmPayment(db, client, { reference, userId: order.clientId! })).toMatchObject({ status: "mismatch" });
    }
    expect((await db.paiementCommande.findUniqueOrThrow({ where: { commandeId: orderId } })).statut).toBe(P.EN_COURS);
  });

  it("records a failed payment, and leaves an abandoned one waiting", async () => {
    const { reference, order, orderId } = await started();
    const waiting = fakePlatform({ status: "pending", amount: toKobo(order.montant) }).client;
    expect(await confirmPayment(db, waiting, { reference, userId: order.clientId! })).toMatchObject({ status: "pending" });
    expect((await db.paiementCommande.findUniqueOrThrow({ where: { commandeId: orderId } })).statut).toBe(P.EN_COURS);

    const failed = fakePlatform({ status: "failed" }).client;
    expect(await confirmPayment(db, failed, { reference, userId: order.clientId! })).toMatchObject({ status: "failed" });
    expect((await db.paiementCommande.findUniqueOrThrow({ where: { commandeId: orderId } })).statut).toBe(P.ECHOUE);
  });

  it("only lets the owner check a payment, and an unknown reference looks the same", async () => {
    const { reference, driver, order } = await started();
    const { client, calls } = fakePlatform();
    await expect(confirmPayment(db, client, { reference, userId: driver.id })).rejects.toMatchObject({ code: "PAYMENT_NOT_FOUND" });
    await expect(confirmPayment(db, client, { reference: "TB-unknown", userId: order.clientId! })).rejects.toMatchObject({ code: "PAYMENT_NOT_FOUND" });
    expect(calls.verify).toHaveLength(0);
  });
});

describe("the payments webhook", () => {
  const paid = (checkout: Record<string, unknown>, type = "checkout.paid") =>
    JSON.stringify({ id: "evt_1", type, created: "2026-10-28T11:00:00Z", data: { checkout: { status: "paid", ...checkout } } });

  async function started() {
    const u = await unpaidOrder();
    const { client } = fakePlatform();
    const { reference } = await initializePayment(db, client, { orderId: u.orderId, userId: u.order.clientId!, email: "a@b.co", callbackUrl: "https://x.test/cb" });
    return { ...u, reference };
  }
  const run = (raw: string, signature: string | null = sign(raw)) => processWebhook(db, { rawBody: raw, signature, secret: SECRET });

  it("rejects a request that is not signed by the platform", async () => {
    const { reference } = await started();
    const raw = paid({ reference });
    await expect(run(raw, "forged")).rejects.toMatchObject({ code: "BAD_SIGNATURE" });
    await expect(run(raw, null)).rejects.toMatchObject({ code: "BAD_SIGNATURE" });
  });

  it("marks the order paid when a signed checkout.paid arrives, even if the customer never came back", async () => {
    const { reference, order, orderId } = await started();
    const raw = paid({ reference, amount: toKobo(order.montant), currency: "NGN", channel: "ussd", paid_at: "2026-10-28T11:00:00Z" });
    expect(await run(raw)).toEqual({ handled: true });
    expect(await db.paiementCommande.findUniqueOrThrow({ where: { commandeId: orderId } })).toMatchObject({ statut: P.VALIDE, canal: "ussd" });
  });

  it("does not trust the event's amount blindly", async () => {
    const { reference, orderId } = await started();
    await run(paid({ reference, amount: 100, currency: "NGN" }));
    expect((await db.paiementCommande.findUniqueOrThrow({ where: { commandeId: orderId } })).statut).toBe(P.EN_COURS);
  });

  it("finds the order from the metadata when the customer paid an earlier attempt", async () => {
    const { order, orderId } = await started();
    await run(paid({ reference: "TB-older-attempt", amount: toKobo(order.montant), currency: "NGN", channel: "card", metadata: { orderId } }));
    const payment = await db.paiementCommande.findUniqueOrThrow({ where: { commandeId: orderId } });
    expect(payment.statut).toBe(P.VALIDE);
    expect(payment.reference).toBe("TB-older-attempt");
  });

  it("ignores other events, unknown payments and unreadable bodies, without error", async () => {
    const { reference } = await started();
    expect(await run(paid({ reference }, "transfer.paid"))).toEqual({ handled: false });
    expect(await run(paid({ reference: "TB-nobody" }))).toEqual({ handled: false });
    expect(await run("not json")).toEqual({ handled: false });
  });

  it("delivering the same event twice pays the order once", async () => {
    const { reference, order } = await started();
    const raw = paid({ reference, amount: toKobo(order.montant), currency: "NGN", channel: "card" });
    await run(raw);
    await run(raw);
    expect(await db.notification.count({ where: { userId: order.clientId!, type: "PAIEMENT" } })).toBe(1);
  });
});
