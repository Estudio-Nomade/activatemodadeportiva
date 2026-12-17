# Mercado Pago Checkout Pro Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Payway card payments with Mercado Pago Checkout Pro (guest card or MP account).

**Architecture:** `placeOrder` creates a Preferences API preference and redirects to `init_point`. A signed webhook re-reads the payment from the API and drives the existing `confirmPayment`. A `MercadoPagoPort` with a `fetch` adapter replaces `PaywayPort`.

**Tech Stack:** Next.js 16.3.8, tRPC 11, Supabase, Zod 4, Vitest 5, `node:crypto`. **No new dependencies** (no `mercadopago` SDK).

**Spec:** `docs/superpowers/specs/2026-12-17-mercadopago-checkout-pro-design.md`

## Global Constraints

- Branch `feat/mercadopago-checkout-pro`. Commits signed (`git commit -S`); if signing fails for lack of TTY, stop and give the human the command.
- Do not push the branch until Task 5 is green (the build is red after Task 3, and every push builds a preview).
- Money is integer cents; convert only at the MP boundary. Code and comments in English; UI copy in Spanish (voseo).
- `payment_method` value is `mercadopago`. No payment-method discount for it. Transfer and cash behave as today.
- Error codes: `PAYMENT_CONFIG_MISSING`, `PAYMENT_LINK_FAILED`, `PAYMENT_NOTIFICATION_INVALID`.
- Env: `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`. **Never ask for real credentials**; tests use fakes.
- Excluded payment types: `ticket` only. Max installments: 1, 3 or 6, default 1.
- Payway data and DB columns stay as history. Do not touch `paraprod` or other unrelated untracked files.
- **Tests delete all orders.** Before `pnpm test`, check that `NEXT_PUBLIC_SUPABASE_URL` in `.env.local` is `127.0.0.1`. Start the DB with `pnpm exec supabase start`.
- Read `node_modules/next/dist/docs/` before changing route handlers or `useSearchParams` usage.

## Deviation from the spec

An unexpected payment (late, or second) is always stored in `orders.mp_extra_payment_id`, including on cancelled orders; `mp_payment_id` only holds the payment that claimed a pending order. This makes repeat notifications detectable by id. Update §6 of the spec to match in Task 4.

## Review Focus

1. Buyer returns from MP before the webhook lands: no second "Pagar" button (Task 5).
2. Buyer returns to `/pedido?code=…` after a rejected payment: can still retry (Task 5).
3. Confirmation fails transiently after the payment was claimed: the MP retry confirms, no false alert (Task 4).
4. Total with non-zero cents: preference amount and webhook comparison agree (Task 2).
5. "Simular notificación" from the MP panel (payment id that does not exist): 200, no retries (Tasks 2 and 4).

---

### Task 0: Branch and pre-existing changes

- [ ] `git switch -c feat/mercadopago-checkout-pro`
- [ ] Commit the already-uncommitted Payway work on its own (`docs/OPS-DEPLOY.md`, `scripts/README-cloud-bootstrap.md`, `scripts/cloud-bootstrap.sql`, `scripts/fix-payway-enum.sql`): `git commit -S -m "docs: payway cloud SQL fixes"`
- [ ] Commit spec and this plan: `git commit -S -m "docs: mercado pago spec and plan"`
- [ ] `pnpm exec supabase start && pnpm exec supabase db reset && pnpm test` (local DB only). Record the baseline; all green expected.

---

### Task 1: Schema

**Files:**
- Create: `supabase/migrations/20261217120000_mercadopago.sql`, `scripts/add-mercadopago.sql` (same content, idempotent, for the cloud SQL editor)
- Modify: `scripts/cloud-bootstrap.sql` (append the same), `scripts/README-cloud-bootstrap.md`, `src/server/db/types.ts` (generated)

**Interfaces produced:** enum value `mercadopago`; `orders.mp_payment_id text null`, `orders.mp_extra_payment_id text null`; `store_settings.mp_max_installments int not null default 1 check (between 1 and 36)`; `mp_webhook_events(id, received_at, payload jsonb, order_id uuid references orders(id) on delete set null, processed_at, error text)` with RLS enabled and no policies.

- [ ] Write the migration with `add value if not exists`, `add column if not exists`, `create table if not exists`. It must not *use* the new enum value.
- [ ] `pnpm exec supabase db reset` → applies cleanly.
- [ ] `pnpm exec supabase gen types typescript --local > src/server/db/types.ts`; `git diff` shows only the new items (and formatting).
- [ ] Run `scripts/add-mercadopago.sql` twice against the local DB → no error the second time.
- [ ] `pnpm test` → green. Commit `feat(db): mercado pago columns and webhook events`.

---

### Task 2: Mercado Pago adapter, config and signature

**Files:**
- Create: `src/server/payments/mercadopago/{port,config,http-adapter,signature}.ts`, `http-adapter.test.ts`, `signature.test.ts`
- Modify: `src/server/domain/errors.ts` (add the three `PAYMENT_*` codes; keep `PAYWAY_*` until Task 6)

**Interfaces produced:**

```ts
// port.ts
export type CreatePreferenceInput = {
  orderId: string; code: string; amountCents: number; maxInstallments: number;
  customerEmail: string; expiresAt: string /* ISO */; returnUrl: string; notificationUrl: string;
};
export type MercadoPagoPayment = {
  id: string; status: string; currency: string; amountCents: number;
  externalReference: string | null; installments: number;
};
export type MercadoPagoPort = {
  createPreference(input: CreatePreferenceInput): Promise<{ paymentLink: string }>;
  getPayment(id: string): Promise<MercadoPagoPayment | null>; // null on 404
};
// config.ts
export function loadMercadoPagoConfig(env?: NodeJS.ProcessEnv): { accessToken: string; webhookSecret: string };
// throws PAYMENT_CONFIG_MISSING only when MP_ACCESS_TOKEN is empty; webhookSecret may be ""
// http-adapter.ts
export function createMercadoPagoHttpAdapter(config: { accessToken: string }, deps?: { fetch?: typeof fetch }): MercadoPagoPort;
// signature.ts
export function verifyWebhookSignature(input: {
  xSignature: string | null; xRequestId: string | null; dataId: string | null; secret: string;
}): boolean;
```

- [ ] **Tests first.** `http-adapter.test.ts`, with a mocked `fetch`:

```ts
// createPreference, amountCents 1234567, https URLs
expect(url).toBe("https://api.mercadopago.com/checkout/preferences");
expect(headers.Authorization).toBe("Bearer TOKEN");
expect(body).toEqual({
  items: [{ id: ORDER_ID, title: "Pedido ACT-X", quantity: 1, unit_price: 12345.67, currency_id: "ARS" }],
  external_reference: ORDER_ID,
  payer: { email: "b@example.com" },
  back_urls: { success: RETURN, pending: RETURN, failure: RETURN },
  auto_return: "approved",
  notification_url: NOTIFY,
  expires: true,
  expiration_date_to: "2026-12-18T12:00:00.000+00:00",
  payment_methods: { installments: 3, excluded_payment_types: [{ id: "ticket" }] },
});
expect(result).toEqual({ paymentLink: INIT_POINT }); // init_point, never sandbox_init_point
```
Also: `http://localhost:3000` URLs → body has no `back_urls`, `auto_return`, `notification_url`; non-2xx or missing `init_point` → rejects `{ code: "PAYMENT_LINK_FAILED" }`; `getPayment` maps `{ id: 9, status: "approved", currency_id: "ARS", transaction_amount: 12345.67, external_reference: ORDER_ID, installments: 3 }` → `{ id: "9", amountCents: 1234567, ... }`; missing or `0` `installments` → `1` (the column has `check >= 1`); 404 → `null`; 500 → rejects `PAYMENT_NOTIFICATION_INVALID`.

`signature.test.ts`: with `secret = "s"`, `expected = createHmac("sha256","s").update("id:123;request-id:req-1;ts:1700000000;").digest("hex")`:
valid header `ts=1700000000,v1=<expected>` → true; no `x-request-id`, signed over `id:123;ts:1700000000;` → true; wrong hash, different dataId, missing header, empty secret, hash of wrong length → false.

- [ ] Run `pnpm test mercadopago` → FAIL (modules missing).
- [ ] Implement. Date: `new Date(expiresAt).toISOString().replace("Z", "+00:00")`. Amount: `amountCents / 100` out, `Math.round(x * 100)` in, `installments: Math.max(1, Number(raw) || 1)`. "https" check is on `returnUrl`. `getPayment` URL: `https://api.mercadopago.com/v1/payments/${encodeURIComponent(id)}`. Signature comparison with `timingSafeEqual` after a length check.
- [ ] Run → PASS. Commit `feat(payments): mercado pago adapter and signature check`.

---

### Task 3: Server checkout switches to Mercado Pago

`pnpm test` gates this task; `pnpm build` is expected to fail on UI types until Task 5.

**Files:**
- Modify: `src/server/domain/checkout/{place-order,create-payment-link,installments}.ts`, `src/server/domain/pricing/calculate-totals.ts`, `src/server/domain/orders/order-select.ts`, `src/server/trpc/context.ts`, `src/server/trpc/routers/{checkout,settings}.ts`, `src/server/trpc/routers/admin/settings.ts`
- Delete: `src/server/domain/checkout/installments.test.ts`
- Test: `place-order.test.ts`, `calculate-totals.test.ts`, `order-select.test.ts`, `orders/transitions.test.ts`, `orders/expire-reservations.test.ts`; create `checkout/create-payment-link.test.ts`

**Interfaces:**
- Consumes: Task 2 port and adapter.
- Produces:
  - `PaymentMethod = "mercadopago" | "transfer" | "cash"`
  - `PlaceOrderDeps.mp: MercadoPagoPort` (replaces `payway`); `PlaceOrderInput` loses `installments`
  - `PlaceOrderResult.link_error: "PAYMENT_LINK_FAILED" | "PAYMENT_CONFIG_MISSING" | null`
  - `createOrderPaymentLink(order: { id: string; code: string; email: string; total_cents: number; reservation_expires_at: string }, deps: { db; mp; appBaseUrl }): Promise<string>` in `create-payment-link.ts`, used by both `createPaymentLink` and `placeOrder`
  - `MP_MAX_INSTALLMENTS_OPTIONS = [1, 3, 6] as const` (only export of `installments.ts`)
  - admin settings input `mp_max_installments?: 1 | 3 | 6`
  - `OrderDetailRow.mp_payment_id`, `.mp_extra_payment_id` (`string | null`); `isMissingOrdersPaymentColumn`

- [ ] Update tests: fake port `{ createPreference: async () => ({ paymentLink: "https://mp.test/checkout" }), getPayment: async () => null }`; `paymentMethod: "mercadopago"`, no `installments`. Keep every existing case. Add to `place-order.test.ts`: the input passed to `createPreference` has `orderId === order.id`, `amountCents === order.total_cents`, `maxInstallments === 1`, `expiresAt` equal to the order's reservation expiry, `returnUrl === "http://localhost:3000/pedido?code=" + order.code`, `notificationUrl === "http://localhost:3000/api/mercadopago/notifications"`.
- [ ] `create-payment-link.test.ts`: pending mercadopago order → `{ payment_link }`; expired reservation → `RESERVATION_EXPIRED` and `createPreference` not called; transfer order → `VALIDATION_ERROR`.
- [ ] `pnpm test` → FAIL.
- [ ] Implement. `createOrderPaymentLink` reads `mp_max_installments` from `store_settings` (fallback 1). `placeOrder` still sends `installments: 1` to `place_order_tx` (the RPC is unchanged) and stops writing `payway_*`. `context.ts` `resolveMercadoPago()` loads config lazily per call, as `resolvePayway` does now. Remove `installments` from the `quote` / `placeOrder` inputs, `INSTALLMENTS_NOT_ALLOWED` from errors, `payway_installments` from both settings routers. In `order-select.ts` swap the `payway_*` columns for `mp_payment_id, mp_extra_payment_id` and keep the core/full fallback.
- [ ] `pnpm test` → PASS. Commit `feat(checkout): create mercado pago preference`.

---

### Task 4: Webhook

**Files:**
- Create: `src/server/domain/payments/handle-mercadopago-notification.ts` + `.test.ts`, `src/app/api/mercadopago/notifications/route.ts` + `route.test.ts`
- Modify: `src/server/push/port.ts` (event `"order.payment_review"`), `src/server/domain/push/payloads.ts`, spec §6

**Interfaces produced:**

```ts
export type NotificationOutcome =
  "confirmed" | "already_processed" | "not_approved" | "ignored" | "amount_mismatch" | "unexpected_payment";
export function handleMercadoPagoNotification(
  input: { paymentId: string; body: unknown },
  deps: { db: ServiceClient; email: EmailPort; push: PushPort; mp: MercadoPagoPort },
): Promise<NotificationOutcome>; // throws only for transient failures
export function paymentReviewPayload(input: { orderId: string; code: string }): AdminPushPayload;
// title "Revisar pago", body `${code} · pago recibido sin pedido pendiente`, tag `order-${orderId}-review`
```

Algorithm (order matters):

1. Insert the event row.
2. `getPayment`; `null` → `ignored`.
3. `externalReference` not a UUID → `ignored`. Look the order up with `.eq("id", …)`; query error → throw; no row → `ignored`.
4. Status not `approved` → `not_approved`.
5. `payment.id === order.mp_extra_payment_id` → `already_processed`.
6. `payment.id === order.mp_payment_id` and status not `pendiente_pago`/`cancelado` → `already_processed`.
7. Currency not `ARS` or amount ≠ `total_cents` → `amount_mismatch` (record in event `error`).
8. Status `pendiente_pago`: **claim** with a conditional update setting `mp_payment_id` and `installments` where `id` matches and `mp_payment_id` is null or equals this id. Claimed → `confirmPayment` → `confirmed`. On `INVALID_TRANSITION` re-read the order and re-run from step 5 (once). On `STOCK_INSUFFICIENT` → unexpected. Any other error → throw. Not claimed → unexpected.
9. Unexpected: set `mp_extra_payment_id`, push `paymentReviewPayload`, → `unexpected_payment`.

Comment at step 9: `// shortcut: one extra payment per order; a third overwrites it (all stay in mp_webhook_events).`

Route: `POST`. `type` query ≠ `"payment"` → 200 (before any signature check). `MP_WEBHOOK_SECRET` empty or `PAYMENT_CONFIG_MISSING` → 503. Bad signature (`x-signature`, `x-request-id`, query `data.id`) → 401. No `data.id` → 200. Handled → 200. Thrown → 500.

- [ ] **Tests first.** `route.test.ts` (no DB): `?type=merchant_order` unsigned → 200; `?topic=payment&id=1` unsigned → 200; `?type=payment&data.id=1` unsigned → 401; secret unset → 503.
- [ ] `handle-mercadopago-notification.test.ts` (local DB, same cleanup as `place-order.test.ts`, plus `mp_webhook_events`), one test per row; `push` is a `vi.fn`:

| Case | Expect |
|---|---|
| approved, pending order | `confirmed`; status `pago_confirmado`; `mp_payment_id`, `installments` saved; stock decremented once |
| same notification again, then after `preparando` | `already_processed`; no review push |
| `pending` / `rejected` | `not_approved`; status unchanged |
| `getPayment` → null; `externalReference` `null`, `"abc"`, random UUID | `ignored` |
| amount off by 1 cent; currency `USD` | `amount_mismatch`; status unchanged |
| cancelled (expired) order, approved | `unexpected_payment`; status `cancelado`; `mp_extra_payment_id` saved; review push once; repeat → `already_processed` |
| second payment id on a paid order | `unexpected_payment`; `mp_payment_id` unchanged |
| `mp_payment_id` already set to this id but still `pendiente_pago` (crashed retry) | `confirmed` |
| `getPayment` cancels the order before returning (expiry race) | `unexpected_payment` |
| `stock_on_hand` set to 0 before approval | `unexpected_payment`; status `pendiente_pago` |
| `getPayment` throws | rejects |

- [ ] `pnpm test` → FAIL. Implement. `pnpm test` → PASS.
- [ ] Update spec §6 per "Deviation". Commit `feat(payments): mercado pago webhook`.

---

### Task 5: UI, admin and copy

**Files:**
- Create: `src/lib/payments/return-status.ts` + `.test.ts`
- Modify: `src/app/checkout/page.tsx`, `src/app/pedido/page.tsx`, `src/app/admin/pedidos/[id]/page.tsx`, `src/app/admin/config/page.tsx`, `src/app/medios-de-pago/page.tsx`, `src/components/store/order-status-banner.tsx`, `src/lib/admin/auth.ts`, `auth-labels.test.ts`, `src/server/email/templates.ts`

**Interfaces produced:** `isPaymentReturnPending(params: URLSearchParams): boolean` — true when `status` (or `collection_status`) is `approved`, `pending` or `in_process`.

- [ ] Tests first: `return-status.test.ts` → true for `status=approved`, `collection_status=in_process`; false for `status=rejected`, `status=null`, empty. `auth-labels.test.ts`: `paymentMethodLabel("mercadopago")` → `"Mercado Pago"`, `"payway"` still `"Payway"` (history). Run → FAIL; implement; PASS.
- [ ] Checkout: radio label "Tarjeta / Mercado Pago", hint "Con tu cuenta o como invitado · cuotas en Mercado Pago"; delete the installments selector, state and input; button "Pagar con Mercado Pago", pending "Redirigiendo a Mercado Pago…"; link error "No pudimos abrir Mercado Pago. Completá el pago desde el seguimiento del pedido."
- [ ] `/pedido`: `tokenForActions` falls back to `sessionStorage.getItem("order_token_" + order.code)` (written by checkout, never read today); read it in an effect to avoid a hydration mismatch. On a pending mercadopago order, if `isPaymentReturnPending` show "Estamos confirmando tu pago. Puede demorar unos minutos." plus a refresh button, instead of "Pagar con Mercado Pago".
- [ ] Admin order detail: hide manual confirm for `mercadopago` and `payway` (pending payway orders expire on their own); show `Mercado Pago id`; when `mp_extra_payment_id` is set, a prominent alert "Pago recibido sin pedido pendiente (id …). Devolvelo desde Mercado Pago o entregá el pedido a mano."
- [ ] Admin config: replace the checkboxes with a radio/select "Máximo de cuotas" (1, 3, 6), help "El comprador elige las cuotas en Mercado Pago. El “sin interés” se activa en tu cuenta de Mercado Pago."
- [ ] `/medios-de-pago`, banner and `order_created` email: Mercado Pago copy (card or account, cuotas chosen there, 24 h reservation).
- [ ] `pnpm test && pnpm lint && pnpm build` → all pass.
- [ ] `pnpm dev`, check in a browser: checkout with no `MP_ACCESS_TOKEN` creates the order and shows the link error; admin config saves the maximum. Commit `feat(ui): mercado pago checkout and admin`.

---

### Task 6: Remove Payway and update docs

**Files:**
- Delete: `src/server/payments/payway/`, `src/server/domain/payments/handle-payway-notification.ts`, `src/app/api/payway/`
- Modify: `errors.ts` (drop `PAYWAY_*`), `.env.example`, `AGENTS.md`, `docs/contracts/{domain-invariants,procedure-map,backend-for-frontend}.md`, `docs/OPS-DEPLOY.md`, `docs/ONBOARDING.md`, `docs/FRONTEND-HANDOFF.md`

- [ ] Delete and remove the codes. `.env.example`: `MP_ACCESS_TOKEN=`, `MP_WEBHOOK_SECRET=` replace `PAYWAY_*`.
- [ ] `AGENTS.md`: replace the "Payway hosted checkout is in scope… Do not add Mercado Pago" line with Mercado Pago Checkout Pro in scope; buyer accounts still out.
- [ ] Contracts: new payment method, codes, webhook route and outcomes, no installments input, `mp_max_installments`.
- [ ] `OPS-DEPLOY.md`: run `scripts/add-mercadopago.sql` **before** deploying; env vars; get the webhook secret in Tus integraciones (event "Pagos"); plus the launch checklist below.
- [ ] `grep -rni payway src .env.example` → only history: the `"payway"` label, admin manual-confirm guard and generated `db/types.ts`.
- [ ] `pnpm test && pnpm lint && pnpm build` → pass. Commit `chore: remove payway`.

---

## Launch checklist (with the client, not part of the tasks)

- MP accepts the first real preference (date format, `expiration_date_from` requirement, `ticket` id vs `GET /v1/payment_methods`).
- Guest card payment and MP account payment both confirm the order.
- Notifications sent to `notification_url` arrive signed. If not: configure the URL in the MP panel and drop `notification_url`.
- Test purchases use a buyer email and account different from the seller's (MP generally rejects paying yourself).
- Vercel Deployment Protection blocks webhooks on previews unless bypassed.
- Remove `PAYWAY_*` from Vercel after deploy.
