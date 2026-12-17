import type { ServiceClient } from "@/server/db/supabase";

/** Columns always present (cloud DBs behind on payment migrations). */
export const ORDER_SELECT_CORE = `
  id, code, access_token, status, customer_name, phone, email,
  shipping_method, payment_method, subtotal_cents, discount_cents,
  shipping_cents, total_cents, shipping_address, reservation_expires_at,
  cancel_reason, created_at, updated_at, cancelled_at,
  order_items(id, product_name, color, size, unit_price_cents, qty, variant_id, sku),
  payment_proofs(id, storage_path, uploaded_at)
` as const;

/** Full select when payment migrations are applied. */
export const ORDER_SELECT_FULL = `
  id, code, access_token, status, customer_name, phone, email,
  shipping_method, payment_method, subtotal_cents, discount_cents,
  shipping_cents, total_cents, shipping_address, reservation_expires_at,
  cancel_reason, created_at, updated_at, cancelled_at,
  installments, mp_payment_id, mp_extra_payment_id,
  order_items(id, product_name, color, size, unit_price_cents, qty, variant_id, sku),
  payment_proofs(id, storage_path, uploaded_at)
` as const;

export const ADMIN_ORDER_SELECT_CORE = `
  id, code, access_token, status, customer_name, phone, email,
  shipping_method, payment_method, subtotal_cents, discount_cents,
  shipping_cents, total_cents, shipping_address, reservation_expires_at,
  cancel_reason, created_at, updated_at, cancelled_at,
  order_items(id, product_name, color, size, unit_price_cents, qty, variant_id, sku),
  payment_proofs(id, storage_path, uploaded_at),
  stock_reservations(id, variant_id, qty, status, expires_at)
` as const;

export const ADMIN_ORDER_SELECT_FULL = `
  id, code, access_token, status, customer_name, phone, email,
  shipping_method, payment_method, subtotal_cents, discount_cents,
  shipping_cents, total_cents, shipping_address, reservation_expires_at,
  cancel_reason, created_at, updated_at, cancelled_at,
  installments, mp_payment_id, mp_extra_payment_id,
  order_items(id, product_name, color, size, unit_price_cents, qty, variant_id, sku),
  payment_proofs(id, storage_path, uploaded_at),
  stock_reservations(id, variant_id, qty, status, expires_at)
` as const;

/** True when PostgREST/SQL says a selected column is missing on orders. */
export function isMissingOrdersPaymentColumn(message: string | undefined): boolean {
  const m = (message ?? "").toLowerCase();
  if (!m.includes("does not exist") && !m.includes("could not find")) return false;
  return (
    m.includes("installments") ||
    m.includes("mp_payment_id") ||
    m.includes("mp_extra_payment_id")
  );
}

type OrderRow = Record<string, unknown>;

/** Shape used by admin order detail + public tracking (relations included). */
export type OrderDetailRow = {
  id: string;
  code: string;
  access_token: string;
  status: string;
  customer_name: string;
  phone: string;
  email: string;
  shipping_method: string;
  payment_method: string;
  subtotal_cents: number;
  discount_cents: number;
  shipping_cents: number;
  total_cents: number;
  shipping_address: unknown;
  reservation_expires_at: string | null;
  cancel_reason: string | null;
  created_at: string;
  updated_at: string;
  cancelled_at: string | null;
  installments: number;
  mp_payment_id: string | null;
  mp_extra_payment_id: string | null;
  order_items: Array<{
    id: string;
    product_name: string;
    color: string;
    size: string;
    unit_price_cents: number;
    qty: number;
    variant_id: string | null;
    sku: string | null;
  }> | null;
  payment_proofs: Array<{
    id: string;
    storage_path: string;
    uploaded_at: string;
  }> | null;
  stock_reservations?: Array<{
    id: string;
    variant_id: string;
    qty: number;
    status: string;
    expires_at: string;
  }> | null;
};

function withPaymentDefaults(row: OrderRow): OrderDetailRow {
  return {
    ...(row as unknown as OrderDetailRow),
    installments: typeof row.installments === "number" ? row.installments : 1,
    mp_payment_id: (row.mp_payment_id as string | null | undefined) ?? null,
    mp_extra_payment_id: (row.mp_extra_payment_id as string | null | undefined) ?? null,
  };
}

/**
 * Select one order by code and/or access_token.
 * Falls back when cloud lacks payment columns on `orders`.
 */
export async function selectOrderByCodeOrToken(
  db: ServiceClient,
  input: { code?: string; token?: string },
  mode: "public" | "admin" = "public",
): Promise<{ data: OrderDetailRow | null; error: { message: string } | null }> {
  const full = mode === "admin" ? ADMIN_ORDER_SELECT_FULL : ORDER_SELECT_FULL;
  const core = mode === "admin" ? ADMIN_ORDER_SELECT_CORE : ORDER_SELECT_CORE;

  const run = async (columns: string) => {
    let q = db.from("orders").select(columns);
    if (input.code) q = q.eq("code", input.code);
    if (input.token) q = q.eq("access_token", input.token);
    return q.maybeSingle();
  };

  let { data, error } = await run(full);
  if (error && isMissingOrdersPaymentColumn(error.message)) {
    ({ data, error } = await run(core));
  }

  if (error) return { data: null, error: { message: error.message } };
  if (!data) return { data: null, error: null };
  return { data: withPaymentDefaults(data as unknown as OrderRow), error: null };
}

export async function selectOrderByIdAdmin(
  db: ServiceClient,
  id: string,
): Promise<{ data: OrderDetailRow | null; error: { message: string } | null }> {
  const run = async (columns: string) =>
    db.from("orders").select(columns).eq("id", id).maybeSingle();

  let { data, error } = await run(ADMIN_ORDER_SELECT_FULL);
  if (error && isMissingOrdersPaymentColumn(error.message)) {
    ({ data, error } = await run(ADMIN_ORDER_SELECT_CORE));
  }

  if (error) return { data: null, error: { message: error.message } };
  if (!data) return { data: null, error: null };
  return { data: withPaymentDefaults(data as unknown as OrderRow), error: null };
}
