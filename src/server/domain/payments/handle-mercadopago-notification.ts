import type { Json } from "@/server/db/types";
import type { ServiceClient } from "@/server/db/supabase";
import { DomainError } from "@/server/domain/errors";
import { confirmPayment } from "@/server/domain/orders/transitions";
import { paymentReviewPayload } from "@/server/domain/push/payloads";
import { sendAdminPushBestEffort } from "@/server/domain/push/send-best-effort";
import type { EmailPort } from "@/server/email/port";
import type { MercadoPagoPayment, MercadoPagoPort } from "@/server/payments/mercadopago/port";
import type { PushPort } from "@/server/push/port";

export type NotificationOutcome =
  | "confirmed"
  | "already_processed"
  | "not_approved"
  | "ignored"
  | "amount_mismatch"
  | "unexpected_payment";

type Deps = { db: ServiceClient; email: EmailPort; push: PushPort; mp: MercadoPagoPort };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Throws only for transient failures, so that Mercado Pago retries. */
export async function handleMercadoPagoNotification(
  input: { paymentId: string; body: unknown },
  deps: Deps,
): Promise<NotificationOutcome> {
  // Audit only: a failure here must never block a payment.
  const { data: event } = await deps.db
    .from("mp_webhook_events")
    .insert({ payload: (input.body ?? { paymentId: input.paymentId }) as NonNullable<Json> })
    .select("id")
    .single();
  const mark = async (patch: { order_id?: string; processed_at?: string; error?: string }) => {
    if (event) await deps.db.from("mp_webhook_events").update(patch).eq("id", event.id);
  };

  try {
    const payment = await deps.mp.getPayment(input.paymentId);
    const orderId = payment?.externalReference;
    const order = orderId && UUID.test(orderId) ? await loadOrder(deps.db, orderId) : null;
    if (!payment || !order) {
      await mark({ processed_at: new Date().toISOString() });
      return "ignored";
    }
    await mark({ order_id: order.id });

    const outcome = await settle(payment, order, deps);
    await mark({
      processed_at: new Date().toISOString(),
      ...(outcome === "amount_mismatch" && {
        error: `payment ${payment.id}: ${payment.amountCents} ${payment.currency}, expected ${order.total_cents} ARS`,
      }),
    });
    return outcome;
  } catch (e) {
    await mark({ error: e instanceof Error ? e.message : "unknown" });
    throw e;
  }
}

async function loadOrder(db: ServiceClient, id: string) {
  const { data, error } = await db
    .from("orders")
    .select("id, code, status, total_cents, mp_payment_id, mp_extra_payment_id")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new DomainError("CONFLICT", error.message);
  return data;
}

async function settle(
  payment: MercadoPagoPayment,
  order: NonNullable<Awaited<ReturnType<typeof loadOrder>>>,
  deps: Deps,
  retried = false,
): Promise<NotificationOutcome> {
  if (payment.status !== "approved") return "not_approved";
  // Repeats are recognised by payment id, never by order status alone.
  if (payment.id === order.mp_extra_payment_id) return "already_processed";
  if (
    payment.id === order.mp_payment_id &&
    order.status !== "pendiente_pago" &&
    order.status !== "cancelado"
  ) {
    return "already_processed";
  }
  // On a cancelled order any approved money is flagged, whatever the amount.
  const mismatch = payment.currency !== "ARS" || payment.amountCents !== order.total_cents;
  if (mismatch && order.status !== "cancelado") {
    await flagForReview(payment, order, deps);
    return "amount_mismatch";
  }

  if (order.status === "pendiente_pago" && (await claim(payment, order.id, deps.db))) {
    try {
      await confirmPayment(order.id, { db: deps.db, email: deps.email, push: deps.push });
      return "confirmed";
    } catch (e) {
      const code = e instanceof DomainError ? e.code : null;
      if (code === "INVALID_TRANSITION" && !retried) {
        const fresh = await loadOrder(deps.db, order.id);
        if (fresh) return settle(payment, fresh, deps, true);
      }
      if (code !== "STOCK_INSUFFICIENT") throw e;
    }
  }

  await flagForReview(payment, order, deps);
  return "unexpected_payment";
}

/** Approved money that no pending order is waiting for: keep its id and tell the admins. */
async function flagForReview(
  payment: MercadoPagoPayment,
  order: NonNullable<Awaited<ReturnType<typeof loadOrder>>>,
  deps: Deps,
) {
  // shortcut: one extra payment per order; a third overwrites it (all stay in mp_webhook_events).
  const { error } = await deps.db
    .from("orders")
    .update({ mp_extra_payment_id: payment.id, updated_at: new Date().toISOString() })
    .eq("id", order.id);
  if (error) throw new DomainError("CONFLICT", error.message);
  await sendAdminPushBestEffort(
    deps.push,
    paymentReviewPayload({ orderId: order.id, code: order.code }),
  );
}

/** Single conditional update, so two payments can never both claim an order. */
async function claim(payment: MercadoPagoPayment, orderId: string, db: ServiceClient) {
  // The id goes into a PostgREST filter string.
  if (!/^\d+$/.test(payment.id)) {
    throw new DomainError("PAYMENT_NOTIFICATION_INVALID", "Unexpected payment id format");
  }
  const { data, error } = await db
    .from("orders")
    .update({
      mp_payment_id: payment.id,
      installments: payment.installments,
      updated_at: new Date().toISOString(),
    })
    .eq("id", orderId)
    .or(`mp_payment_id.is.null,mp_payment_id.eq.${payment.id}`)
    .select("id");
  if (error) throw new DomainError("CONFLICT", error.message);
  return data.length > 0;
}
