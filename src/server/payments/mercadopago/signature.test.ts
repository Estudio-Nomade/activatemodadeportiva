import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyWebhookSignature } from "./signature";

const sign = (manifest: string) => createHmac("sha256", "s").update(manifest).digest("hex");
const expected = sign("id:123;request-id:req-1;ts:1700000000;");
const valid = {
  xSignature: `ts=1700000000,v1=${expected}`,
  xRequestId: "req-1",
  dataId: "123",
  secret: "s",
};

describe("verifyWebhookSignature", () => {
  it("accepts a valid signature", () => {
    expect(verifyWebhookSignature(valid)).toBe(true);
  });

  it("omits the request id from the manifest when the header is absent", () => {
    expect(
      verifyWebhookSignature({
        ...valid,
        xRequestId: null,
        xSignature: `ts=1700000000,v1=${sign("id:123;ts:1700000000;")}`,
      }),
    ).toBe(true);
  });

  it.each([
    ["wrong hash", { xSignature: `ts=1700000000,v1=${"0".repeat(64)}` }],
    ["different dataId", { dataId: "124" }],
    ["missing header", { xSignature: null }],
    ["empty secret", { secret: "" }],
    ["hash of wrong length", { xSignature: "ts=1700000000,v1=abc" }],
  ])("rejects: %s", (_name, override) => {
    expect(verifyWebhookSignature({ ...valid, ...override })).toBe(false);
  });
});
