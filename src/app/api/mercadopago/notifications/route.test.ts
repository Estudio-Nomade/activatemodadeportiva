import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const handle = vi.hoisted(() => vi.fn());
vi.mock("@/server/domain/payments/handle-mercadopago-notification", () => ({
  handleMercadoPagoNotification: handle,
}));

import { POST } from "./route";

const BASE = "https://shop.example.com/api/mercadopago/notifications";

const post = (query: string, headers: Record<string, string> = {}) =>
  POST(new Request(`${BASE}${query}`, { method: "POST", headers, body: '{"a":1}' }));

const signed = (manifest: string) => ({
  "x-signature": `ts=1,v1=${createHmac("sha256", "s").update(manifest).digest("hex")}`,
  "x-request-id": "r",
});

describe("POST /api/mercadopago/notifications", () => {
  beforeEach(() => {
    vi.stubEnv("MP_ACCESS_TOKEN", "t");
    vi.stubEnv("MP_WEBHOOK_SECRET", "s");
    handle.mockReset().mockResolvedValue("confirmed");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(["?type=merchant_order", "?topic=payment&id=1"])(
    "acknowledges %s without a signature",
    async (query) => {
      expect((await post(query)).status).toBe(200);
      expect(handle).not.toHaveBeenCalled();
    },
  );

  it("rejects an unsigned payment notification", async () => {
    expect((await post("?type=payment&data.id=1")).status).toBe(401);
    expect(handle).not.toHaveBeenCalled();
  });

  it.each(["MP_WEBHOOK_SECRET", "MP_ACCESS_TOKEN"])("answers 503 without %s", async (name) => {
    vi.stubEnv(name, "");
    expect((await post("?type=payment&data.id=1")).status).toBe(503);
  });

  it("handles a signed payment notification", async () => {
    const res = await post("?type=payment&data.id=1", signed("id:1;request-id:r;ts:1;"));
    expect(res.status).toBe(200);
    expect(handle).toHaveBeenCalledWith({ paymentId: "1", body: { a: 1 } }, expect.anything());
  });

  it("acknowledges a signed notification without data.id", async () => {
    expect((await post("?type=payment", signed("request-id:r;ts:1;"))).status).toBe(200);
    expect(handle).not.toHaveBeenCalled();
  });

  it("answers 500 so Mercado Pago retries when handling fails", async () => {
    handle.mockRejectedValue(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post("?type=payment&data.id=1", signed("id:1;request-id:r;ts:1;"));
    expect(res.status).toBe(500);
  });
});
