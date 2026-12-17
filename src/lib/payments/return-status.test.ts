import { describe, expect, it } from "vitest";
import { isPaymentReturnPending } from "./return-status";

const check = (query: string) => isPaymentReturnPending(new URLSearchParams(query));

describe("isPaymentReturnPending", () => {
  it.each([
    "status=approved",
    "status=pending",
    "collection_status=in_process",
  ])("is true for %s", (query) => {
    expect(check(query)).toBe(true);
  });

  it.each(["status=rejected", "status=null", "code=ACT-1", ""])("is false for %j", (query) => {
    expect(check(query)).toBe(false);
  });
});
