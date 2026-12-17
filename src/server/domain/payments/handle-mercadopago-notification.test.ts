import { beforeEach, describe, expect, it, vi } from "vitest";
import { createServiceClient, type ServiceClient } from "@/server/db/supabase";
import { placeOrder } from "@/server/domain/checkout/place-order";
import { cancelOrder, startPreparing } from "@/server/domain/orders/transitions";
import { consoleEmail } from "@/server/email/console";
import type { MercadoPagoPayment, MercadoPagoPort } from "@/server/payments/mercadopago/port";
import { consolePush } from "@/server/push/console";
import type { PushPort } from "@/server/push/port";
import { handleMercadoPagoNotification } from "./handle-mercadopago-notification";

const VARIANT_M = "33333333-3333-4333-a333-333333333001";
const NONE = "00000000-0000-0000-0000-000000000000";

type Order = Awaited<ReturnType<typeof makeOrder>>;

const db = createServiceClient();
const sendToAdmins = vi.fn<PushPort["sendToAdmins"]>(async () => {});
const push: PushPort = { sendToAdmins };

const fakeMp = (getPayment: MercadoPagoPort["getPayment"]): MercadoPagoPort => ({
  createPreference: async () => ({ paymentLink: "https://mp.test/checkout" }),
  getPayment,
});

function makeOrder() {
  return placeOrder(
    {
      customerName: "Webhook Buyer",
      phone: "+54911111111",
      email: "hook@example.com",
      shippingMethod: "pickup",
      paymentMethod: "mercadopago",
      shippingAddress: null,
      lines: [{ variantId: VARIANT_M, qty: 2 }],
    },
    {
      db,
      email: consoleEmail,
      push: consolePush,
      mp: fakeMp(async () => null),
      appBaseUrl: "http://localhost:3000",
    },
  );
}

function paymentFor(order: Order, over: Partial<MercadoPagoPayment> = {}): MercadoPagoPayment {
  return {
    id: "1001",
    status: "approved",
    currency: "ARS",
    amountCents: order.total_cents,
    externalReference: order.id,
    installments: 3,
    ...over,
  };
}

function notify(
  payment: MercadoPagoPayment | null,
  options: { db?: ServiceClient; mp?: MercadoPagoPort } = {},
) {
  return handleMercadoPagoNotification(
    { paymentId: payment?.id ?? "999", body: { type: "payment" } },
    {
      db: options.db ?? db,
      email: consoleEmail,
      push,
      mp: options.mp ?? fakeMp(async () => payment),
    },
  );
}

async function row(order: Order) {
  const { data } = await db
    .from("orders")
    .select("status, installments, mp_payment_id, mp_extra_payment_id")
    .eq("id", order.id)
    .single();
  return data!;
}

async function stock() {
  const { data } = await db
    .from("product_variants")
    .select("stock_on_hand")
    .eq("id", VARIANT_M)
    .single();
  return data!.stock_on_hand;
}

const reviewPushes = () =>
  sendToAdmins.mock.calls.filter(([p]) => p.event === "order.payment_review").length;

/** Makes one operation on one table answer with a database error. */
function failing(table: string, operation: "select" | "insert" | "update"): ServiceClient {
  const broken: unknown = new Proxy(
    {},
    {
      get: (_t, key) =>
        key === "then"
          ? (resolve: (v: unknown) => void) => resolve({ data: null, error: { message: "db down" } })
          : () => broken,
    },
  );
  return {
    rpc: db.rpc.bind(db),
    from: (name: "orders") => {
      const real = db.from(name);
      return new Proxy(real, {
        get: (target, key) => {
          if (name === table && key === operation) return () => broken;
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  } as unknown as ServiceClient;
}

describe("handleMercadoPagoNotification", () => {
  beforeEach(async () => {
    await db.from("mp_webhook_events").delete().neq("id", NONE);
    await db.from("stock_reservations").delete().neq("id", NONE);
    await db.from("order_items").delete().neq("id", NONE);
    await db.from("orders").delete().neq("id", NONE);
    await db.from("product_variants").update({ stock_on_hand: 5 }).eq("id", VARIANT_M);
    sendToAdmins.mockClear();
  });

  it("confirms an approved payment and records it", async () => {
    const order = await makeOrder();
    await expect(notify(paymentFor(order))).resolves.toBe("confirmed");
    expect(await row(order)).toMatchObject({
      status: "pago_confirmado",
      mp_payment_id: "1001",
      mp_extra_payment_id: null,
      installments: 3,
    });
    expect(await stock()).toBe(3);
    const { data: events } = await db.from("mp_webhook_events").select("*");
    expect(events).toMatchObject([{ order_id: order.id, error: null }]);
    expect(events![0].processed_at).not.toBeNull();
  });

  it("ignores repeats, even once the order moved on", async () => {
    const order = await makeOrder();
    await notify(paymentFor(order));
    await expect(notify(paymentFor(order))).resolves.toBe("already_processed");
    await startPreparing(order.id, { db, email: consoleEmail, push: consolePush });
    await expect(notify(paymentFor(order))).resolves.toBe("already_processed");
    expect(await stock()).toBe(3);
    expect(reviewPushes()).toBe(0);
  });

  it.each(["pending", "rejected"])("does nothing for a %s payment", async (status) => {
    const order = await makeOrder();
    await expect(notify(paymentFor(order, { status }))).resolves.toBe("not_approved");
    expect(await row(order)).toMatchObject({ status: "pendiente_pago", mp_payment_id: null });
  });

  it("ignores payments that do not belong to an order", async () => {
    const order = await makeOrder();
    await expect(notify(null)).resolves.toBe("ignored");
    for (const externalReference of [null, "abc", "99999999-9999-4999-a999-999999999999"]) {
      await expect(notify(paymentFor(order, { externalReference }))).resolves.toBe("ignored");
    }
    expect(await row(order)).toMatchObject({ status: "pendiente_pago" });
  });

  it.each([
    ["amount off by one cent", (o: Order) => ({ amountCents: o.total_cents + 1 })],
    ["another currency", () => ({ currency: "USD" })],
  ])("flags without confirming: %s", async (_name, over) => {
    const order = await makeOrder();
    await expect(notify(paymentFor(order, over(order)))).resolves.toBe("amount_mismatch");
    expect(await row(order)).toMatchObject({ status: "pendiente_pago", mp_payment_id: null });
    const { data: events } = await db.from("mp_webhook_events").select("error");
    expect(events![0].error).toContain("1001");
    expect((await row(order)).mp_extra_payment_id).toBe("1001");
    await expect(notify(paymentFor(order, over(order)))).resolves.toBe("already_processed");
    expect(reviewPushes()).toBe(1);
    expect(await stock()).toBe(5);
  });

  it("flags a payment on a cancelled order once", async () => {
    const order = await makeOrder();
    await cancelOrder(order.id, "expired", { db, email: consoleEmail, push: consolePush });
    await expect(notify(paymentFor(order))).resolves.toBe("unexpected_payment");
    expect(await row(order)).toMatchObject({
      status: "cancelado",
      mp_payment_id: null,
      mp_extra_payment_id: "1001",
    });
    await expect(notify(paymentFor(order))).resolves.toBe("already_processed");
    expect(reviewPushes()).toBe(1);
    expect(await stock()).toBe(5);
  });

  it.each([
    ["another amount", (o: Order) => ({ amountCents: o.total_cents - 100 })],
    ["another currency", () => ({ currency: "USD" })],
  ])("always flags a payment on a cancelled order: %s", async (_name, over) => {
    const order = await makeOrder();
    await cancelOrder(order.id, "expired", { db, email: consoleEmail, push: consolePush });
    await expect(notify(paymentFor(order, over(order)))).resolves.toBe("unexpected_payment");
    expect(await row(order)).toMatchObject({
      status: "cancelado",
      mp_extra_payment_id: "1001",
    });
    expect(reviewPushes()).toBe(1);
  });

  it("flags a second payment on a paid order", async () => {
    const order = await makeOrder();
    await notify(paymentFor(order));
    await expect(notify(paymentFor(order, { id: "1002" }))).resolves.toBe("unexpected_payment");
    expect(await row(order)).toMatchObject({
      mp_payment_id: "1001",
      mp_extra_payment_id: "1002",
    });
    expect(reviewPushes()).toBe(1);
  });

  it("confirms when a retry finds its own claim on a pending order", async () => {
    const order = await makeOrder();
    await db.from("orders").update({ mp_payment_id: "1001" }).eq("id", order.id);
    await expect(notify(paymentFor(order))).resolves.toBe("confirmed");
    expect(reviewPushes()).toBe(0);
  });

  it("flags the payment when the order expired while asking Mercado Pago", async () => {
    const order = await makeOrder();
    const mp = fakeMp(async () => {
      await cancelOrder(order.id, "expired", { db, email: consoleEmail, push: consolePush });
      return paymentFor(order);
    });
    await expect(notify(paymentFor(order), { mp })).resolves.toBe("unexpected_payment");
  });

  it("reclassifies when the order is cancelled between the claim and the confirmation", async () => {
    const order = await makeOrder();
    const racing = {
      from: db.from.bind(db),
      rpc: async (fn: "confirm_payment_tx", args: { p_order_id: string }) => {
        await cancelOrder(order.id, "expired", { db, email: consoleEmail, push: consolePush });
        return db.rpc(fn, args);
      },
    } as unknown as ServiceClient;
    await expect(notify(paymentFor(order), { db: racing })).resolves.toBe("unexpected_payment");
    expect(await row(order)).toMatchObject({
      status: "cancelado",
      mp_extra_payment_id: "1001",
    });
    expect(reviewPushes()).toBe(1);
  });

  it("flags the payment when stock is gone", async () => {
    const order = await makeOrder();
    await db.from("product_variants").update({ stock_on_hand: 0 }).eq("id", VARIANT_M);
    await expect(notify(paymentFor(order))).resolves.toBe("unexpected_payment");
    expect(await row(order)).toMatchObject({
      status: "pendiente_pago",
      mp_extra_payment_id: "1001",
    });
    await expect(notify(paymentFor(order))).resolves.toBe("already_processed");
  });

  it("confirms only one of two concurrent payments", async () => {
    const order = await makeOrder();
    const outcomes = await Promise.all([
      notify(paymentFor(order, { id: "1001" })),
      notify(paymentFor(order, { id: "1002" })),
    ]);
    expect([...outcomes].sort()).toEqual(["confirmed", "unexpected_payment"]);
    const saved = await row(order);
    expect(saved.status).toBe("pago_confirmado");
    expect([saved.mp_payment_id, saved.mp_extra_payment_id].sort()).toEqual(["1001", "1002"]);
    expect(await stock()).toBe(3);
  });

  it("handles the same payment notified twice at once", async () => {
    const order = await makeOrder();
    const outcomes = await Promise.all([notify(paymentFor(order)), notify(paymentFor(order))]);
    expect([...outcomes].sort()).toEqual(["already_processed", "confirmed"]);
    expect(await stock()).toBe(3);
    expect(reviewPushes()).toBe(0);
  });

  it("throws when Mercado Pago cannot be reached, and records why", async () => {
    const mp = fakeMp(async () => {
      throw new Error("mp down");
    });
    await expect(notify(null, { mp })).rejects.toThrow("mp down");
    const { data: events } = await db.from("mp_webhook_events").select("error, processed_at");
    expect(events).toEqual([{ error: "mp down", processed_at: null }]);
  });

  it.each(["select", "update"] as const)("throws when the order %s fails", async (operation) => {
    const order = await makeOrder();
    await expect(notify(paymentFor(order), { db: failing("orders", operation) })).rejects.toThrow(
      "db down",
    );
    expect(await row(order)).toMatchObject({ status: "pendiente_pago" });
  });

  it("throws when the extra payment cannot be saved", async () => {
    const order = await makeOrder();
    await notify(paymentFor(order));
    await expect(
      notify(paymentFor(order, { id: "1002" }), { db: failing("orders", "update") }),
    ).rejects.toThrow("db down");
    expect(reviewPushes()).toBe(0);
  });

  it("still confirms when the audit event cannot be stored", async () => {
    const order = await makeOrder();
    await expect(
      notify(paymentFor(order), { db: failing("mp_webhook_events", "insert") }),
    ).resolves.toBe("confirmed");
  });

  it("rejects a payment id that is not digits", async () => {
    const order = await makeOrder();
    await expect(notify(paymentFor(order, { id: "1),id.neq.x" }))).rejects.toMatchObject({
      code: "PAYMENT_NOTIFICATION_INVALID",
    });
  });
});
