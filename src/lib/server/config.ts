import "server-only";
import { randomBytes } from "node:crypto";
import { AppError } from "./errors";

export function isDemo() {
  return process.env.APP_MODE !== "connected";
}
export function configured(value: string | undefined): value is string {
  return Boolean(value && !value.startsWith("replace_") && value.trim());
}
export function required(name: string) {
  const value = process.env[name];
  if (!configured(value))
    throw new AppError(
      503,
      "SERVICE_NOT_CONFIGURED",
      "This service hasn't been connected yet. Ask the app owner to complete setup.",
    );
  return value;
}
const globals = globalThis as typeof globalThis & { voyagerDemoSecret?: string };
export function sessionSecret() {
  if (configured(process.env.SESSION_SECRET) && process.env.SESSION_SECRET.length >= 32)
    return process.env.SESSION_SECRET;
  if (!isDemo()) throw new Error("SESSION_SECRET must contain at least 32 random characters.");
  globals.voyagerDemoSecret ??= randomBytes(32).toString("hex");
  return globals.voyagerDemoSecret;
}
export function limit(name: string, fallback: number) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, fallback) : fallback;
}
export function publicConfig() {
  return {
    mode: isDemo() ? "demo" : "connected",
    mapsKey: configured(process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY)
      ? process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY
      : null,
    mapId: configured(process.env.GOOGLE_MAPS_MAP_ID) ? process.env.GOOGLE_MAPS_MAP_ID : null,
  };
}
