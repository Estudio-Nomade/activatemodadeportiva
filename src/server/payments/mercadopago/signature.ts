import { createHmac, timingSafeEqual } from "node:crypto";

/** Same algorithm as the official SDK: HMAC-SHA256 over the manifest, missing parts omitted. */
export function verifyWebhookSignature(input: {
  xSignature: string | null;
  xRequestId: string | null;
  dataId: string | null;
  secret: string;
}): boolean {
  const { xSignature, xRequestId, dataId, secret } = input;
  if (!xSignature || !secret) return false;

  const parts = new Map(
    xSignature.split(",").map((part) => {
      const [key, ...value] = part.split("=");
      return [key.trim(), value.join("=").trim()] as const;
    }),
  );
  const ts = parts.get("ts");
  const received = parts.get("v1");
  if (!ts || !received) return false;

  const manifest =
    (dataId ? `id:${dataId};` : "") +
    (xRequestId ? `request-id:${xRequestId};` : "") +
    `ts:${ts};`;
  const expected = Buffer.from(createHmac("sha256", secret).update(manifest).digest("hex"));
  const actual = Buffer.from(received);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
