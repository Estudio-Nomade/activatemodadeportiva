import { beforeEach, describe, expect, it, vi } from "vitest";
import { createServiceClient } from "@/server/db/supabase";
import { consoleEmail } from "@/server/email/console";
import type { MercadoPagoPort } from "@/server/payments/mercadopago/port";
import { consolePush } from "@/server/push/console";
import { createPaymentLink } from "./create-payment-link";
import { placeOrder } from "./place-order";

const VARIANT_M = "33333333-3333-4333-a333-333333333001";
const NONE = "00000000-0000-0000-0000-000000000000";
const appBaseUrl = "http://localhost:3000";

function fakeMp() {
  const createPreference = vi.fn<MercadoPagoPort["createPreference"]>(async () => ({
    paymentLink: "https://mp.test/checkout",
  }));
  return { createPreference, getPayment: async () => null };
}

async function makeOrder(paymentMethod: "mercadopago" | "transfer") {
  const db = createServiceClient();
  const order = await placeOrder(
    {
      customerName: "Retry Buyer",
      phone: "+54911111111",
      email: "retry@example.com",
      shippingMethod: "pickup",
      paymentMethod,
      shippingAddress: null,
      lines: [{ variantId: VARIANT_M, qty: 1 }],
    },
    { db, email: consoleEmail, push: consolePush, mp: fakeMp(), appBaseUrl },
  );
  return { db, order };
}

describe("createPaymentLink", () => {
  beforeEach(async () => {
    const db = createServiceClient();
    await db.from("stock_reservations").delete().neq("id", NONE);
    await db.from("order_items").delete().neq("id", NONE);
    await db.from("orders").delete().neq("id", NONE);
    await db.from("product_variants").update({ stock_on_hand: 5 }).eq("id", VARIANT_M);
  });

  it("creates a new preference with the configured installment maximum", async () => {
    const { db, order } = await makeOrder("mercadopago");
    const mp = fakeMp();
    await db.from("store_settings").update({ mp_max_installments: 3 }).eq("id", 1);
    try {
      await expect(
        createPaymentLink({ token: order.access_token }, { db, mp, appBaseUrl }),
      ).resolves.toEqual({ payment_link: "https://mp.test/checkout" });
    } finally {
      await db.from("store_settings").update({ mp_max_installments: 1 }).eq("id", 1);
    }
    expect(mp.createPreference).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        orderId: order.id,
        amountCents: order.total_cents,
        maxInstallments: 3,
        expiresAt: order.reservation_expires_at,
      }),
    );
  });

  it("rejects an expired reservation without calling Mercado Pago", async () => {
    const { db, order } = await makeOrder("mercadopago");
    const mp = fakeMp();
    await db
      .from("orders")
      .update({ reservation_expires_at: new Date(Date.now() - 60_000).toISOString() })
      .eq("id", order.id);
    await expect(
      createPaymentLink({ token: order.access_token }, { db, mp, appBaseUrl }),
    ).rejects.toMatchObject({ code: "RESERVATION_EXPIRED" });
    expect(mp.createPreference).not.toHaveBeenCalled();
  });

  it.each([
    { mp_payment_id: "1001" },
    { mp_extra_payment_id: "1001" },
  ])("refuses a second preference once a payment arrived (%o)", async (received) => {
    const { db, order } = await makeOrder("mercadopago");
    const mp = fakeMp();
    await db.from("orders").update(received).eq("id", order.id);
    await expect(
      createPaymentLink({ token: order.access_token }, { db, mp, appBaseUrl }),
    ).rejects.toMatchObject({ code: "ORDER_NOT_PENDING" });
    expect(mp.createPreference).not.toHaveBeenCalled();
  });

  it("rejects a non Mercado Pago order", async () => {
    const { db, order } = await makeOrder("transfer");
    await expect(
      createPaymentLink({ token: order.access_token }, { db, mp: fakeMp(), appBaseUrl }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("maps unexpected failures to PAYMENT_LINK_FAILED", async () => {
    const { db, order } = await makeOrder("mercadopago");
    const mp = fakeMp();
    mp.createPreference.mockRejectedValue(new TypeError("boom"));
    await expect(
      createPaymentLink({ token: order.access_token }, { db, mp, appBaseUrl }),
    ).rejects.toMatchObject({ code: "PAYMENT_LINK_FAILED" });
  });
});
