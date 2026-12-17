export type CreatePreferenceInput = {
  orderId: string;
  code: string;
  amountCents: number;
  maxInstallments: number;
  customerEmail: string;
  /** ISO timestamp */
  expiresAt: string;
  returnUrl: string;
  notificationUrl: string;
};

export type MercadoPagoPayment = {
  id: string;
  status: string;
  currency: string;
  amountCents: number;
  externalReference: string | null;
  installments: number;
};

export type MercadoPagoPort = {
  createPreference(input: CreatePreferenceInput): Promise<{ paymentLink: string }>;
  /** null when Mercado Pago answers 404 */
  getPayment(id: string): Promise<MercadoPagoPayment | null>;
};
