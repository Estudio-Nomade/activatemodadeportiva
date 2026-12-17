-- Mercado Pago Checkout Pro: enum, order fields, settings, webhook log.
-- Idempotent. Payway columns stay as history.

alter type public.payment_method add value if not exists 'mercadopago';

alter table public.orders
  add column if not exists mp_payment_id text null,
  add column if not exists mp_extra_payment_id text null;

alter table public.store_settings
  add column if not exists mp_max_installments int not null default 1
    constraint store_settings_mp_max_installments_range
    check (mp_max_installments between 1 and 36);

create table if not exists public.mp_webhook_events (
  id uuid primary key default gen_random_uuid(),
  received_at timestamptz not null default now(),
  payload jsonb not null,
  order_id uuid null references public.orders(id) on delete set null,
  processed_at timestamptz null,
  error text null
);

alter table public.mp_webhook_events enable row level security;
