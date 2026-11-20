import "server-only";
import { createHmac } from "node:crypto";
import { repository } from "./repository";
import { configured, sessionSecret } from "./config";
import { AppError } from "./errors";

export async function consumeQuota(
  key: string,
  maximum: number,
  period: "day" | "month" | "minute" = "day",
) {
  const date = new Date().toISOString();
  const bucket =
    period === "month"
      ? date.slice(0, 7)
      : period === "minute"
        ? date.slice(0, 16).replace(/T/g, "_")
        : date.slice(0, 10);
  const id = `${key}_${bucket}`;
  await repository().transaction(async (tx) => {
    const usage = await tx.get<{ count: number }>("usage", id);
    const count = usage?.count ?? 0;
    if (count >= maximum)
      throw new AppError(
        429,
        "QUOTA_REACHED",
        period === "minute"
          ? "Too many requests at once. Wait a minute and try again."
          : "The demo's service allowance has been reached. You can keep editing your trip and try this feature after the allowance resets.",
        true,
      );
    tx.set("usage", id, { count: count + 1, bucket });
  });
}
export function ipKey(ip: string) {
  return createHmac(
    "sha256",
    configured(process.env.IP_HASH_SECRET) ? process.env.IP_HASH_SECRET : sessionSecret(),
  )
    .update(ip)
    .digest("hex")
    .slice(0, 32);
}
