# Migración de Payway a Mercado Pago (Checkout Pro) — diseño

**Fecha:** 2026-12-17
**Estado:** pendiente de aprobación

## 1. Objetivo

Volver a cobrar con tarjeta. Payway no funciona y soporte no responde. El comprador tiene que poder pagar **con su cuenta de Mercado Pago o como invitado cargando su tarjeta**.

**No cambia:** transferencia, efectivo (solo retiro), reserva de stock 24 h, cálculo de totales.

**Fuera de alcance:** formulario de tarjeta dentro de la tienda (Bricks), reembolsos desde el admin (se hacen en el panel de MP), cuentas de comprador, credenciales reales (se configuran después, con la clienta).

## 2. Enfoques considerados

| Enfoque | A favor | En contra |
|---|---|---|
| **Checkout Pro (elegido)** | Invitado y cuenta MP incluidos; reemplaza a Payway casi pieza por pieza; la tienda no toca datos de tarjeta | El comprador sale de la web |
| Checkout Bricks | El comprador se queda en la web | Formulario nuevo, manejo de rechazos, cuenta MP aparte |

Dentro de Checkout Pro se usa la **API de Preferences** (y no Orders) porque permite indicar `notification_url` en cada pago. En la documentación de Orders leída, los avisos se configuran en el panel.

## 3. Flujo

1. `placeOrder { paymentMethod: "mercadopago" }` calcula sin descuento por medio de pago, reserva stock y crea la preferencia.
2. El navegador va a `init_point` (también en pruebas; `sandbox_init_point` está desaconsejado).
3. MP avisa a `/api/mercadopago/notifications`. El servidor consulta `GET /v1/payments/{id}` y, si corresponde, ejecuta `confirmPayment`.
4. El comprador vuelve a `/pedido?code=…`. El retorno **nunca** confirma el pago; solo el aviso.

Reintento: en `/pedido`, "Pagar con Mercado Pago" crea una preferencia nueva con el mismo pedido y el mismo vencimiento.

## 4. Preferencia

| Campo | Valor |
|---|---|
| `items` | Un solo ítem `Pedido {code}` por el total (envío incluido), `ARS` |
| `external_reference` | `order.id` |
| `payer.email` | email del pedido |
| `back_urls`, `auto_return: "approved"` | `/pedido?code=…` |
| `notification_url` | `{app}/api/mercadopago/notifications` |
| `expires`, `expiration_date_to` | `true`, `reservation_expires_at` |
| `payment_methods.installments` | máximo configurado en admin |
| `payment_methods.excluded_payment_types` | `ticket` |

Si `NEXT_PUBLIC_APP_URL` no es `https` (local), se omiten `back_urls`, `auto_return` y `notification_url`.

Se excluyen los medios offline porque pueden acreditarse después de las 24 h, con el stock ya liberado.

## 5. Cuotas (propuesta a confirmar)

- El comprador elige las cuotas **dentro de Mercado Pago**; desaparece el selector del checkout.
- El admin configura solo el **máximo** (1, 3 o 6; por defecto 1).
- "Sin interés" se activa en la cuenta de MP de la clienta; no requiere código.
- Al confirmar, `orders.installments` guarda las cuotas realmente usadas.

## 6. Notificaciones

- **Primero el tipo, después la firma.** Lo que no sea `type=payment` (incluidos avisos viejos `topic=…` o `merchant_order`, que no van firmados) responde 200 sin procesar.
- Firma `x-signature` obligatoria: HMAC-SHA256 con `MP_WEBHOOK_SECRET` sobre `id:{data.id};request-id:{x-request-id};ts:{ts};` (se omite la parte que falte), comparación en tiempo constante. Es el algoritmo del SDK oficial, implementado con `node:crypto`, sin dependencia nueva. Inválida: 401.
- El cuerpo del aviso no se usa como fuente de verdad: estado, monto y `external_reference` salen de la consulta a la API.
- Confirma solo si `status = approved`, la moneda es ARS y `transaction_amount` en centavos es igual a `total_cents`.
- Cada aviso queda en `mp_webhook_events`.

MP reintenta todo lo que no sea 200/201 durante días, así que cada caso tiene salida explícita:

| Caso | Respuesta y efecto |
|---|---|
| `external_reference` ausente o que no es UUID (cobro ajeno a la web) | 200, se registra. Se valida el formato antes de consultar la base |
| Pedido inexistente | 200, se registra, sin efecto |
| Pago aprobado con monto/moneda distintos en un pedido no cancelado | 200, se registra el error, no confirma, se guarda el id y alerta como pago sin pedido |
| Pago aprobado sobre un pedido cancelado, con cualquier monto o moneda | 200, se guarda y alerta como pago sin pedido |
| Estado distinto de `approved` | 200, sin efecto |
| Id igual a `orders.mp_extra_payment_id`, o a `orders.mp_payment_id` con el pedido ni pendiente ni cancelado (repetido, aunque ya esté `preparando` o `enviado`) | 200, sin efecto |
| `INVALID_TRANSITION` al confirmar (carrera con el vencimiento u otro aviso) | Se relee el pedido y se vuelve a clasificar |
| `STOCK_INSUFFICIENT` al confirmar (el admin bajó el stock) | 200, alerta al admin como pago sin pedido |
| API de MP o base caídas | 5xx, para que reintente |

Los repetidos se detectan por id de pago, nunca por estado del pedido.

**Pago aprobado sin pedido que lo espere** (pedido cancelado o ya pagado con otro pago): no cambia el estado ni el stock; se guarda el id del pago en el pedido, se manda push al admin y el detalle del pedido muestra un aviso "Pago recibido: devolver desde Mercado Pago o entregar a mano". El push solo llega a admins suscriptos; el aviso en el pedido queda siempre. Todo pago inesperado (tardío o segundo), incluso sobre un pedido cancelado, se guarda en `orders.mp_extra_payment_id`; `mp_payment_id` solo tiene el pago que reclamó un pedido pendiente. Así los avisos repetidos se detectan por id. Se guarda un solo pago extra por pedido: un tercero lo pisa (todos quedan en `mp_webhook_events`).

## 7. Cambios

- **Base:** valor de enum `mercadopago`; `orders.mp_payment_id` y `orders.mp_extra_payment_id`; `store_settings.mp_max_installments`; tabla `mp_webhook_events` (RLS sin políticas). Las RPC no cambian. Se regenera `src/server/db/types.ts`. Los datos y columnas de Payway se conservan como historial.
- **SQL cloud:** script idempotente `scripts/add-mercadopago.sql`, más `cloud-bootstrap.sql` actualizado. Se ejecuta **antes** de desplegar.
- **Servidor:** `src/server/payments/mercadopago/` (puerto y adaptador con `fetch`) reemplaza a `payway/`. Errores `PAYWAY_*` pasan a `PAYMENT_CONFIG_MISSING`, `PAYMENT_LINK_FAILED`, `PAYMENT_NOTIFICATION_INVALID`, actualizados en los contratos.
- **UI:** checkout, `/pedido`, detalle y configuración del admin, `/medios-de-pago`, emails.
- **Env:** `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`. Se quitan `PAYWAY_*`. Sin credenciales, el pedido se crea igual y muestra el error de link, como hoy.
- **Docs:** `AGENTS.md` (hoy prohíbe agregar Mercado Pago), `domain-invariants.md`, `procedure-map.md`, `backend-for-frontend.md`, `OPS-DEPLOY.md`, `.env.example`.

Los pedidos Payway pendientes, si hay, vencen solos.

## 8. Pruebas

- Automáticas, con `fetch` simulado: armado de la preferencia, firma válida e inválida, aviso aprobado, pendiente, rechazado, repetido, monto distinto, pago sobre pedido cancelado, cobro ajeno, repetido con el pedido en `preparando`, carrera con el vencimiento, `placeOrder` con Mercado Pago.
- Con las credenciales, primero: **que MP acepte la preferencia**. Verificar el formato de fecha de `expiration_date_to`, si exige `expiration_date_from`, y los tipos excluidos contra `GET /v1/payment_methods`.
- Los previews de Vercel con Deployment Protection bloquean los avisos de MP salvo que se configure un bypass.
- Con las credenciales de la clienta, antes de salir: pago como invitado y con cuenta, y **confirmar que los avisos enviados a `notification_url` llegan firmados** (la documentación leída no lo dice). Si no llegan firmados, se configura la URL en el panel de MP y se quita `notification_url`.

## 9. Fuentes

- [Checkout Pro (Preferences)](https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-preferences/overview)
- [Crear preferencia](https://www.mercadopago.com.ar/developers/es/reference/online-payments/checkout-pro-preferences/create-preference/post)
- [Notificaciones](https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-preferences/payment-notifications)
- [Validador de firma del SDK oficial](https://github.com/mercadopago/sdk-nodejs/blob/master/src/utils/webhook/index.ts)
