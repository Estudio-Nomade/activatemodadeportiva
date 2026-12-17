import { NextResponse } from "next/server";
import { createServiceClient } from "@/server/db/supabase";
import { DomainError } from "@/server/domain/errors";
import { handleMercadoPagoNotification } from "@/server/domain/payments/handle-mercadopago-notification";
import { consoleEmail } from "@/server/email/console";
import { createResendEmail } from "@/server/email/resend";
import { loadMercadoPagoConfig } from "@/server/payments/mercadopago/config";
import { createMercadoPagoHttpAdapter } from "@/server/payments/mercadopago/http-adapter";
import { verifyWebhookSignature } from "@/server/payments/mercadopago/signature";
import { resolvePush } from "@/server/push/resolve";

export async function POST(req: Request) {
  const params = new URL(req.url).searchParams;
  // Legacy topic=… and merchant_order notices are unsigned: acknowledge before checking.
  if (params.get("type") !== "payment") return NextResponse.json({ ok: true });

  try {
    const config = loadMercadoPagoConfig();
    if (!config.webhookSecret) {
      return NextResponse.json({ error: "webhook secret not configured" }, { status: 503 });
    }

    const paymentId = params.get("data.id");
    const signed = verifyWebhookSignature({
      xSignature: req.headers.get("x-signature"),
      xRequestId: req.headers.get("x-request-id"),
      dataId: paymentId,
      secret: config.webhookSecret,
    });
    if (!signed) return NextResponse.json({ error: "invalid signature" }, { status: 401 });
    if (!paymentId) return NextResponse.json({ ok: true });

    const db = createServiceClient();
    const outcome = await handleMercadoPagoNotification(
      { paymentId, body: await req.json().catch(() => null) },
      {
        db,
        email: process.env.RESEND_API_KEY ? createResendEmail() : consoleEmail,
        push: resolvePush(db),
        mp: createMercadoPagoHttpAdapter(config),
      },
    );
    return NextResponse.json({ ok: true, outcome });
  } catch (e) {
    if (e instanceof DomainError && e.code === "PAYMENT_CONFIG_MISSING") {
      return NextResponse.json({ error: e.message }, { status: 503 });
    }
    console.error("mercado pago notification", e);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
