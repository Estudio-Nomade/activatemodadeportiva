import type { ServiceClient } from "@/server/db/supabase";
import { DomainError } from "@/server/domain/errors";
import type { MercadoPagoPort } from "@/server/payments/mercadopago/port";

export type CreatePaymentLinkDeps = {
  db: ServiceClient;
  mp: MercadoPagoPort;
  appBaseUrl: string;
  now?: Date;
};

export async function createOrderPaymentLink(
  order: {
    id: string;
    code: string;
    email: string;
    total_cents: number;
    reservation_expires_at: string;
  },
  deps: { db: ServiceClient; mp: MercadoPagoPort; appBaseUrl: string },
): Promise<string> {
  const { data: settings } = await deps.db
    .from("store_settings")
    .select("mp_max_installments")
    .eq("id", 1)
    .maybeSingle();

  const app = deps.appBaseUrl.replace(/\/$/, "");
  const { paymentLink } = await deps.mp.createPreference({
    orderId: order.id,
    code: order.code,
    amountCents: order.total_cents,
    maxInstallments: settings?.mp_max_installments ?? 1,
    customerEmail: order.email,
    expiresAt: order.reservation_expires_at,
    returnUrl: `${app}/pedido?code=${encodeURIComponent(order.code)}`,
    notificationUrl: `${app}/api/mercadopago/notifications`,
  });
  return paymentLink;
}

export async function createPaymentLink(
  input: { token: string },
  deps: CreatePaymentLinkDeps,
): Promise<{ payment_link: string }> {
  const { data: order, error } = await deps.db
    .from("orders")
    .select(
      "id, code, email, status, payment_method, total_cents, reservation_expires_at, mp_payment_id, mp_extra_payment_id",
    )
    .eq("access_token", input.token)
    .maybeSingle();

  if (error || !order) {
    throw new DomainError("ORDER_NOT_FOUND", "Order not found");
  }

  if (order.status !== "pendiente_pago") {
    throw new DomainError("ORDER_NOT_PENDING", "Order is not pending payment");
  }

  if (order.payment_method !== "mercadopago") {
    throw new DomainError("VALIDATION_ERROR", "Order is not a Mercado Pago payment");
  }

  // Approved money already arrived: a new preference would charge twice.
  if (order.mp_payment_id || order.mp_extra_payment_id) {
    throw new DomainError("ORDER_NOT_PENDING", "Order already has a payment");
  }

  const now = deps.now ?? new Date();
  const expiresAt = order.reservation_expires_at;
  if (!expiresAt || new Date(expiresAt).getTime() < now.getTime()) {
    throw new DomainError("RESERVATION_EXPIRED", "Reservation window expired");
  }

  try {
    return {
      payment_link: await createOrderPaymentLink(
        { ...order, reservation_expires_at: expiresAt },
        deps,
      ),
    };
  } catch (e) {
    if (e instanceof DomainError) throw e;
    throw new DomainError("PAYMENT_LINK_FAILED", "Could not create Mercado Pago payment link");
  }
}
