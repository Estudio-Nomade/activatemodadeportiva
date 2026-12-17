import { DomainError } from "@/server/domain/errors";

export function loadMercadoPagoConfig(env: NodeJS.ProcessEnv = process.env): {
  accessToken: string;
  webhookSecret: string;
} {
  const accessToken = env.MP_ACCESS_TOKEN?.trim() ?? "";
  if (!accessToken) {
    throw new DomainError("PAYMENT_CONFIG_MISSING", "MP_ACCESS_TOKEN is not configured");
  }
  return { accessToken, webhookSecret: env.MP_WEBHOOK_SECRET?.trim() ?? "" };
}
