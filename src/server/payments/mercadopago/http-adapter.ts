import { DomainError, type DomainErrorCode } from "@/server/domain/errors";
import type { CreatePreferenceInput, MercadoPagoPort } from "./port";

const API_URL = "https://api.mercadopago.com";

export function createMercadoPagoHttpAdapter(
  config: { accessToken: string },
  deps?: { fetch?: typeof fetch },
): MercadoPagoPort {
  const fetchImpl = deps?.fetch ?? fetch;

  /** Returns null only for a 404 when `allowNotFound`; every other failure throws `code`. */
  async function request(
    path: string,
    code: DomainErrorCode,
    options: { body?: unknown; allowNotFound?: boolean } = {},
  ): Promise<Record<string, unknown> | null> {
    let status: number;
    let text: string;
    try {
      const res = await fetchImpl(`${API_URL}${path}`, {
        method: options.body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          "Content-Type": "application/json",
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(10_000),
      });
      status = res.status;
      text = await res.text();
    } catch (error) {
      throw new DomainError(code, `Mercado Pago request failed: ${String(error)}`);
    }
    if (status === 404 && options.allowNotFound) return null;
    if (status < 200 || status >= 300) {
      throw new DomainError(code, `Mercado Pago answered ${status}: ${text}`);
    }
    try {
      return Object(JSON.parse(text)) as Record<string, unknown>;
    } catch {
      throw new DomainError(code, `Mercado Pago sent invalid JSON: ${text}`);
    }
  }

  return {
    async createPreference(input: CreatePreferenceInput) {
      const back = input.returnUrl;
      // Mercado Pago rejects non-public URLs, so local runs go without return or webhook.
      const urls = back.startsWith("https://")
        ? {
            back_urls: { success: back, pending: back, failure: back },
            auto_return: "approved",
            notification_url: input.notificationUrl,
          }
        : {};
      const json = await request("/checkout/preferences", "PAYMENT_LINK_FAILED", {
        body: {
          items: [
            {
              id: input.orderId,
              title: `Pedido ${input.code}`,
              quantity: 1,
              unit_price: input.amountCents / 100,
              currency_id: "ARS",
            },
          ],
          external_reference: input.orderId,
          payer: { email: input.customerEmail },
          ...urls,
          expires: true,
          expiration_date_to: new Date(input.expiresAt).toISOString().replace("Z", "+00:00"),
          payment_methods: {
            installments: input.maxInstallments,
            excluded_payment_types: [{ id: "ticket" }],
          },
        },
      });
      const paymentLink = json?.init_point;
      if (typeof paymentLink !== "string" || !paymentLink) {
        throw new DomainError("PAYMENT_LINK_FAILED", "Mercado Pago response missing init_point");
      }
      return { paymentLink };
    },

    async getPayment(id: string) {
      const json = await request(
        `/v1/payments/${encodeURIComponent(id)}`,
        "PAYMENT_NOTIFICATION_INVALID",
        { allowNotFound: true },
      );
      if (!json) return null;
      const { status, currency_id, transaction_amount, external_reference } = json;
      // Docs say number, their sample response says string ("24.50").
      const amount =
        typeof transaction_amount === "number" ||
        (typeof transaction_amount === "string" && transaction_amount.trim())
          ? Number(transaction_amount)
          : NaN;
      if (
        json.id == null ||
        typeof status !== "string" ||
        typeof currency_id !== "string" ||
        !Number.isFinite(amount)
      ) {
        throw new DomainError("PAYMENT_NOTIFICATION_INVALID", "Mercado Pago payment is incomplete");
      }
      return {
        id: String(json.id),
        status,
        currency: currency_id,
        amountCents: Math.round(amount * 100),
        externalReference: typeof external_reference === "string" ? external_reference : null,
        installments: Math.max(1, Number(json.installments) || 1),
      };
    },
  };
}
