# Domain invariants (Activate backend)

Operational rules the API and UI must respect. Server is source of truth.

## Money

- All amounts are **integer cents** (ARS). Never floats for totals.
- Unit price for a line: `promo_price_cents ?? list_price_cents` on the product.

## Totals algorithm (`calculateTotals`)

Order of operations:

1. **subtotalCents** = Σ (`unitPriceCents * qty`) over lines
2. **discountCents** =
   - `mercadopago` → **0** (no payment-method discount)
   - legacy `transfer` / `cash` → `floor(subtotalCents * paymentDiscountBps / 10_000)`
3. **shippingCents**:
    - `pickup` → `0`
    - `andreani` | `andreani_sucursal` → `0` if `(subtotalCents - discountCents) >= free_shipping_threshold_cents`, else `andreani_fee_cents`
 4. **totalCents** = `subtotalCents - discountCents + shippingCents`

### Payment × shipping combo

- **transfer** — CBU/alias + optional proof upload; works with **pickup**, **andreani**, or **andreani_sucursal**. Product % discount (`payment_discount_bps`).
- **cash** — only with **pickup** (pay at local). Same product % discount. Else `INVALID_PAYMENT_SHIPPING_COMBO`.
- **mercadopago** — card or Mercado Pago account (Checkout Pro); works with **pickup**, **andreani**, or **andreani_sucursal**. **No** payment-method discount.
- **Installments** are chosen by the buyer inside Mercado Pago. The admin only sets the maximum (`store_settings.mp_max_installments`: 1, 3 or 6). Clients send no installments; the webhook stores the real value in `orders.installments`.
- `payway` is a legacy value: historic orders keep it, no new orders use it.

**Never trust client-computed totals.** Quote and placeOrder recompute on the server.

## Mercado Pago Checkout Pro

- After `placeOrder` with `mercadopago`, the server creates a preference and returns `payment_link` (`init_point`). It may be null with `link_error` (`PAYMENT_LINK_FAILED` | `PAYMENT_CONFIG_MISSING`); the order still exists.
- The preference expires with the reservation and excludes `ticket` (offline) payments.
- **`POST /api/mercadopago/notifications`** confirms: signature required, payment re-read from the API, then `confirm_payment_tx` only if `approved`, ARS and the amount equals `total_cents`. The return URL never confirms.
- Repeats are detected by payment id, never by order status.
- Approved money with no order waiting for it (cancelled, already paid, no stock, wrong amount or currency) is **not** applied: the id is stored in `orders.mp_extra_payment_id` and admins get a push. Refund or deliver by hand.
- Retry: `checkout.createPaymentLink` with the order `access_token` while `pendiente_pago` and no payment has arrived (`mp_payment_id` and `mp_extra_payment_id` both null), else `ORDER_NOT_PENDING`.
- Admins cannot confirm `mercadopago` orders by hand in the UI.

## Stock

```
available = stock_on_hand - sum(active reservation qty for variant)
```

- Reservations with `status = 'active'` count against availability.
- Catalog `getProduct` exposes **`available`** per variant — use that for cart UI.
- Catalog `listProducts` / `search` expose **`is_sold_out`** (all variants `available <= 0`, or no variants) for grid badges.
- Duplicate `variantId` lines are **merged** (sum qty) before stock checks.
- Only **published** products can be quoted/ordered.
- `assertLinesInStock`: if any line `qty > available` → `STOCK_INSUFFICIENT`.
- `placeOrder` / `confirmPayment` / `cancelOrder` use atomic SQL RPCs (`place_order_tx`, `confirm_payment_tx`, `cancel_order_tx`).

## Shipping address

- `andreani` requires `shippingAddress` with at least `line1`, `city`, `postalCode`.
- `andreani_sucursal` requires `shippingAddress` with at least `branchName`, `line1`, `city`, `postalCode`.
- `pickup` does not require address.

## Tracking secrets

- `orders.getByCode` does **not** return `access_token`.
- Magic link uses `access_token` via `getByToken` / email only.
- Order codes are high-entropy (`ACT-` + 10 chars), not sequential 6-digit.

## Reservation window (24h)

- On `placeOrder`, `reservation_expires_at = now + 24 hours`.
- While status is `pendiente_pago`, stock stays reserved.
- Cron / `jobs:expire` cancels orders where `status = pendiente_pago` and `reservation_expires_at < now` (`cancel_reason = expired`), releasing reservations.

## Order status machine

| From | To | Notes |
|------|-----|--------|
| `pendiente_pago` | `pago_confirmado`, `cancelado` | mercadopago: confirm via webhook |
| `pago_confirmado` | `preparando`, `cancelado` | |
| `preparando` | `listo_retiro` | only if `shipping_method = pickup` |
| `preparando` | `enviado` | only if shipping_method is andreani or andreani_sucursal |
| `preparando` | `cancelado` | |
| `listo_retiro` | `entregado`, `cancelado` | |
| `enviado` | `entregado`, `cancelado` | |
| `entregado` / `cancelado` | — | terminal |

Invalid move → `INVALID_TRANSITION`.

Cancel reasons: `admin` | `expired`.

## Admin Web Push

- Best-effort only (same as email): failures never fail `placeOrder` / `confirmPayment`.
- Events: order created, payment confirmed, payment to review (money with no pending order), stock low on **checkout reservation** when quote-time `available` crosses into ≤ 2 (`before = line.available`, `after = available - qty`). Admin manual stock edits do **not** push in v1.
- No customer PII or `access_token` in push payloads.

## Domain error codes (`data.domainCode`)

| Code | Meaning |
|------|---------|
| `VALIDATION_ERROR` | Bad input / missing fields |
| `UNAUTHORIZED` | Missing/invalid auth (also tRPC `UNAUTHORIZED`) |
| `FORBIDDEN` | Authenticated but not admin |
| `STOCK_INSUFFICIENT` | Not enough available stock |
| `INVALID_PAYMENT_SHIPPING_COMBO` | cash without pickup |
| `ORDER_NOT_FOUND` | Unknown code/token/id |
| `ORDER_NOT_PENDING` | e.g. proof upload / pay link when not `pendiente_pago` |
| `RESERVATION_EXPIRED` | Action after reservation window |
| `INVALID_TRANSITION` | Status machine violation |
| `CONFLICT` | Concurrent update / conflict |
| `PAYMENT_CONFIG_MISSING` | Mercado Pago env not configured |
| `PAYMENT_LINK_FAILED` | Could not create the payment link |
| `PAYMENT_NOTIFICATION_INVALID` | Could not read the notified payment |
