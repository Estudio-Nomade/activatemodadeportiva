import { describe, expect, it } from "vitest";
import { isMissingOrdersPaymentColumn } from "./order-select";

describe("isMissingOrdersPaymentColumn", () => {
  it("detects missing installments column", () => {
    expect(
      isMissingOrdersPaymentColumn('column orders.installments does not exist'),
    ).toBe(true);
  });

  it("detects missing mercado pago columns", () => {
    expect(
      isMissingOrdersPaymentColumn(
        "Could not find the 'mp_payment_id' column of 'orders' in the schema cache",
      ),
    ).toBe(true);
  });

  it("detects a missing extra payment column", () => {
    expect(
      isMissingOrdersPaymentColumn("column orders.mp_extra_payment_id does not exist"),
    ).toBe(true);
  });

  it("ignores unrelated errors", () => {
    expect(isMissingOrdersPaymentColumn("permission denied")).toBe(false);
    expect(isMissingOrdersPaymentColumn(undefined)).toBe(false);
  });
});
