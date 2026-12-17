/** Buyer-facing ES labels for payment_method enum values. */
export const PAYMENT_METHOD_LABEL: Record<string, string> = {
  transfer: "Transferencia",
  cash: "Efectivo",
  mercadopago: "Mercado Pago",
  payway: "Payway",
};

export function paymentMethodLabel(method: string | null | undefined): string {
  if (!method) return "—";
  return PAYMENT_METHOD_LABEL[method] ?? method;
}
