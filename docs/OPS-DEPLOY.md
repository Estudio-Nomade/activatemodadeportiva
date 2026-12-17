# Ops / deploy — Activate Moda Deportiva

Checklist cloud + GitHub + Vercel. Actualizado **2026-12-17**.

**Dominio de producción:** `https://activatemodadeportiva.com`  
(`www` opcional; `NEXT_PUBLIC_APP_URL` debe ser el canónico sin slash final.)

---

## Cloud Supabase (project `ujsrqqblhayumojskrow`)

URL: `https://ujsrqqblhayumojskrow.supabase.co`  
JWT `ref` must be **`ujsrqqbl…` (double q)**.

### Audit 2026-10-09 (service_role REST)

| Check | Status |
|-------|--------|
| Core tables + categories (21) | OK |
| Buckets `product-images` (public), `payment-proofs` (private), `size-guides` (public) | OK |
| Payway migration (`payway` enum, order cols, `payway_webhook_events`, `store_settings.payway_installments`) | **OK (applied)** |
| RPC `place_order_tx` / confirm / cancel | OK (prior audit) |
| Published products | **1** (seed — load real catalog post-deploy via admin) |
| `admin_profiles` | **0 rows — BLOCKER** |
| Auth users | **0 — BLOCKER** (create admin before go-live) |
| Instagram | set |
| WhatsApp phone | **empty** (admin Config post-deploy) |
| CBU/alias text | set (editable in admin anytime) |

**Do not re-run** full `scripts/cloud-bootstrap.sql` if tables already exist (`42P07`).

Payway columns and tables stay as history. Fresh empty project: full `scripts/cloud-bootstrap.sql`.

---

## Mercado Pago rollout (en este orden)

1. **SQL** — SQL Editor → `scripts/add-mercadopago.sql` → Run (idempotente). **Antes** de desplegar.
2. **Webhook en Mercado Pago** — [Tus integraciones](https://www.mercadopago.com.ar/developers/panel/app) → la aplicación → Webhooks: URL `https://activatemodadeportiva.com/api/mercadopago/notifications`, evento **Pagos**. Guardar y copiar la clave secreta. Se puede hacer antes de desplegar.
3. **Env vars** en Vercel Production, todas juntas: `MP_ACCESS_TOKEN` (credencial productiva), `MP_WEBHOOK_SECRET` (la del paso 2) y `NEXT_PUBLIC_APP_URL` canónica con `https` y sin redirect (si no es `https`, MP no recibe URL de retorno ni de aviso).
4. **Deploy** de producción.

Verificar después del deploy con “Simular notificación” en el panel de MP: debe responder 200. Un 401 indica secreto incorrecto; un 503, variables faltantes.

Después: borrar `PAYWAY_*` de Vercel. Los pedidos Payway pendientes vencen solos.

### Checklist de lanzamiento (con la clienta)

- [ ] MP acepta la primera preferencia (formato de fecha, si pide `expiration_date_from`, id `ticket` contra `GET /v1/payment_methods`).
- [ ] Pago como invitado con tarjeta y pago con cuenta MP confirman el pedido.
- [ ] Un pago en 3 cuotas (con interés si la clienta lo ofrece) confirma el pedido; `transaction_amount` es igual al total del pedido (comparar con `transaction_details.total_paid_amount`).
- [ ] Los avisos enviados a `notification_url` llegan firmados. Si no: dejar solo la URL del panel y quitar `notification_url` del código.
- [ ] Probar con email y cuenta de comprador distintos de los del vendedor (MP suele rechazar pagarse a uno mismo).
- [ ] "Sin interés" activado en la cuenta de MP si corresponde; máximo de cuotas en Admin → Config.
- [ ] Los previews de Vercel con Deployment Protection bloquean el webhook salvo bypass.

---

### Admin user (required before useful admin)

1. Supabase Dashboard → Authentication → Users → **Add user** (email + password), confirm email if required.
2. SQL Editor:

```sql
insert into public.admin_profiles (user_id)
values ('<auth-user-uuid>')
on conflict do nothing;
```

3. Login: `https://activatemodadeportiva.com/admin/login`

---

## Env — Vercel Production

Team / project: **`activatemodadeportiva`** (not personal scopes).

| Var | Production value |
|-----|------------------|
| `NEXT_PUBLIC_SUPABASE_URL` | `https://ujsrqqblhayumojskrow.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | anon JWT |
| `SUPABASE_SERVICE_ROLE_KEY` | service_role (never `NEXT_PUBLIC_`) |
| `NEXT_PUBLIC_APP_URL` | **`https://activatemodadeportiva.com`** |
| `CRON_SECRET` | strong random (same value Vercel Cron will send) |
| `EMAIL_FROM` | `Activate <noreply@activatemodadeportiva.com>` (domain verified in Resend) |
| `RESEND_API_KEY` | production key |
| `MP_ACCESS_TOKEN` | production access token (Mercado Pago) |
| `MP_WEBHOOK_SECRET` | secret key from Tus integraciones → Webhooks |

### Cron

`vercel.json`: daily `0 3 * * *` → `/api/cron/expire-reservations`  
Vercel sends `Authorization: Bearer $CRON_SECRET` when `CRON_SECRET` is set.

Manual:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" \
  https://activatemodadeportiva.com/api/cron/expire-reservations
```

---

## Domain / DNS

1. Vercel project → Domains → add `activatemodadeportiva.com` (+ `www` if desired).
2. At registrar: records Vercel shows (usually A/CNAME).
3. After SSL green: set `NEXT_PUBLIC_APP_URL=https://activatemodadeportiva.com` and **redeploy**.
4. Resend: verify domain `activatemodadeportiva.com` for `EMAIL_FROM`.

---

## Git / local before deploy

```bash
# Local hygiene (this machine)
# .gitignore must include .codegraph/ (Turbopack breaks on daemon.sock)
git add .gitignore .env.example docs/OPS-DEPLOY.md
git commit -S -m "chore(ops): prod domain checklist, ignore .codegraph"
git push origin main
```

Production deploys from `main` if Git integration is linked to team project.

**CLI pitfall:** personal Vercel login may not see team `activatemodadeportiva`. Use Dashboard or a **team token**.

---

## Ordered go-live (who does what)

| # | Step | Who |
|---|------|-----|
| 1 | Run `scripts/add-mercadopago.sql` (before any deploy) | Human (Dashboard) |
| 2 | MP webhook URL (event Pagos) + copy its secret | Human (MP panel) |
| 3 | Create Auth admin user + `admin_profiles` row | Human (Dashboard) |
| 4 | Vercel: domain `activatemodadeportiva.com` + DNS | Human |
| 5 | Vercel env: `NEXT_PUBLIC_APP_URL` + `MP_ACCESS_TOKEN` + `MP_WEBHOOK_SECRET` + Resend + `CRON_SECRET` | Human |
| 6 | Deploy production (`main` or `vercel --prod`), then MP “Simular notificación” → 200 | Human / CI |
| 7 | Smoke: home → checkout transfer; admin login; cron curl | Dev/Human |
| 8 | Smoke Mercado Pago (launch checklist above) | Human |
| 9 | Admin: CBU, WA, shipping, real catalog | Business (post-deploy OK) |

---

## Post-deploy smoke

1. `https://activatemodadeportiva.com` loads HTTPS  
2. Home → cat → PDP → cart → transfer → éxito → proof upload  
3. cash + pickup only; cash blocked with Andreani  
4. Admin login → confirm payment  
5. Admin: product + image + publish  
6. Cron with `CRON_SECRET`  
7. Mercado Pago payment (if configured) → order leaves `pendiente_pago`  
8. Email received (Resend) or accept console until domain verified  

---

## Not blockers for first deploy

- Real product catalog volume  
- Final CBU/alias copy (admin Config)  
- WhatsApp number  
- Custom home CMS  
- Buyer accounts  

## Out of scope still

MP Bricks, refunds from the admin, fine-grained admin roles, native app.
