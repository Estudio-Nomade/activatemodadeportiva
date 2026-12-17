const IN_FLIGHT = new Set(["approved", "pending", "in_process"]);

/** True when Mercado Pago sent the buyer back with a payment the webhook may not have confirmed yet. */
export function isPaymentReturnPending(params: URLSearchParams): boolean {
  return IN_FLIGHT.has(params.get("status") ?? params.get("collection_status") ?? "");
}
