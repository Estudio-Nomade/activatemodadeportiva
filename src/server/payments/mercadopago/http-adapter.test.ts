import { describe, expect, it, vi } from "vitest";
import { loadMercadoPagoConfig } from "./config";
import { createMercadoPagoHttpAdapter } from "./http-adapter";
import type { CreatePreferenceInput } from "./port";

const ORDER_ID = "11111111-1111-4111-8111-111111111111";
const RETURN = "https://shop.example.com/pedido?code=ACT-X";
const NOTIFY = "https://shop.example.com/api/mercadopago/notifications";
const INIT_POINT = "https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=1";

const input: CreatePreferenceInput = {
  orderId: ORDER_ID,
  code: "ACT-X",
  amountCents: 1234567,
  maxInstallments: 3,
  customerEmail: "b@example.com",
  expiresAt: "2026-12-18T12:00:00+00:00",
  returnUrl: RETURN,
  notificationUrl: NOTIFY,
};

function setup(status: number, body: unknown) {
  const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
  const mp = createMercadoPagoHttpAdapter({ accessToken: "TOKEN" }, { fetch: fetchMock });
  const sent = () => {
    const [url, init] = fetchMock.mock.calls[0];
    return {
      url,
      signal: init?.signal,
      headers: init?.headers as Record<string, string>,
      body: init?.body ? JSON.parse(init.body as string) : undefined,
    };
  };
  return { mp, sent };
}

const offline = () =>
  createMercadoPagoHttpAdapter(
    { accessToken: "TOKEN" },
    { fetch: async () => Promise.reject(new TypeError("fetch failed")) },
  );

describe("createPreference", () => {
  it("sends the preference and returns init_point", async () => {
    const { mp, sent } = setup(201, {
      init_point: INIT_POINT,
      sandbox_init_point: "https://sandbox.example",
    });
    const result = await mp.createPreference(input);
    const { url, headers, body } = sent();
    expect(url).toBe("https://api.mercadopago.com/checkout/preferences");
    expect(headers.Authorization).toBe("Bearer TOKEN");
    expect(body).toEqual({
      items: [
        { id: ORDER_ID, title: "Pedido ACT-X", quantity: 1, unit_price: 12345.67, currency_id: "ARS" },
      ],
      external_reference: ORDER_ID,
      payer: { email: "b@example.com" },
      back_urls: { success: RETURN, pending: RETURN, failure: RETURN },
      auto_return: "approved",
      notification_url: NOTIFY,
      expires: true,
      expiration_date_to: "2026-12-18T12:00:00.000+00:00",
      payment_methods: { installments: 3, excluded_payment_types: [{ id: "ticket" }] },
    });
    expect(result).toEqual({ paymentLink: INIT_POINT });
  });

  it("omits return and notification URLs when not https", async () => {
    const { mp, sent } = setup(201, { init_point: INIT_POINT });
    await mp.createPreference({
      ...input,
      returnUrl: "http://localhost:3000/pedido?code=ACT-X",
      notificationUrl: "http://localhost:3000/api/mercadopago/notifications",
    });
    const { body } = sent();
    expect(body).not.toHaveProperty("back_urls");
    expect(body).not.toHaveProperty("auto_return");
    expect(body).not.toHaveProperty("notification_url");
  });

  it.each([
    [400, { message: "bad" }],
    [201, { sandbox_init_point: INIT_POINT }],
  ])("fails with PAYMENT_LINK_FAILED on %i without a usable link", async (status, body) => {
    await expect(setup(status, body).mp.createPreference(input)).rejects.toMatchObject({
      code: "PAYMENT_LINK_FAILED",
    });
  });

  it("fails with PAYMENT_LINK_FAILED when the network is down", async () => {
    await expect(offline().createPreference(input)).rejects.toMatchObject({
      code: "PAYMENT_LINK_FAILED",
    });
  });
});

describe("getPayment", () => {
  const payment = {
    id: 9,
    status: "approved",
    currency_id: "ARS",
    transaction_amount: 12345.67,
    external_reference: ORDER_ID,
    installments: 3,
  };

  it("maps the payment to cents", async () => {
    const { mp, sent } = setup(200, payment);
    await expect(mp.getPayment("9")).resolves.toEqual({
      id: "9",
      status: "approved",
      currency: "ARS",
      amountCents: 1234567,
      externalReference: ORDER_ID,
      installments: 3,
    });
    expect(sent().url).toBe("https://api.mercadopago.com/v1/payments/9");
    expect(sent().headers.Authorization).toBe("Bearer TOKEN");
  });

  it.each([undefined, 0])("defaults installments %s to 1", async (installments) => {
    const { mp } = setup(200, { ...payment, installments });
    await expect(mp.getPayment("9")).resolves.toMatchObject({ installments: 1 });
  });

  it("accepts transaction_amount as a numeric string", async () => {
    const { mp } = setup(200, { ...payment, transaction_amount: "24.50" });
    await expect(mp.getPayment("9")).resolves.toMatchObject({ amountCents: 2450 });
  });

  it.each(["", "  ", "abc", null, true])("rejects transaction_amount %j", async (amount) => {
    const { mp } = setup(200, { ...payment, transaction_amount: amount });
    await expect(mp.getPayment("9")).rejects.toMatchObject({
      code: "PAYMENT_NOTIFICATION_INVALID",
    });
  });

  it("gives up after 10 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const { mp, sent } = setup(200, payment);
    await mp.getPayment("9");
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(sent().signal).toBe(timeout.mock.results[0].value);
    timeout.mockRestore();
  });

  it("returns null on 404", async () => {
    await expect(setup(404, {}).mp.getPayment("9")).resolves.toBeNull();
  });

  it.each([
    [500, {}],
    [401, {}],
    [200, { id: 9, status: "approved" }],
  ])("fails with PAYMENT_NOTIFICATION_INVALID on %i", async (status, body) => {
    await expect(setup(status, body).mp.getPayment("9")).rejects.toMatchObject({
      code: "PAYMENT_NOTIFICATION_INVALID",
    });
  });

  it("fails with PAYMENT_NOTIFICATION_INVALID when the network is down", async () => {
    await expect(offline().getPayment("9")).rejects.toMatchObject({
      code: "PAYMENT_NOTIFICATION_INVALID",
    });
  });
});

describe("loadMercadoPagoConfig", () => {
  it("requires only the access token", () => {
    expect(loadMercadoPagoConfig({ NODE_ENV: "test", MP_ACCESS_TOKEN: " t " })).toEqual({
      accessToken: "t",
      webhookSecret: "",
    });
    expect(() => loadMercadoPagoConfig({ NODE_ENV: "test" })).toThrowError(
      expect.objectContaining({ code: "PAYMENT_CONFIG_MISSING" }),
    );
  });
});
