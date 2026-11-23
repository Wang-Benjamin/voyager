"use client";
import {
  planningStages,
  planningPreviewSchema,
  planningClientTimeout,
  type PlanningStage,
  type PlanningPreview,
} from "../domain/planning";
import { itinerarySchema } from "../domain/schema";
import type { Auth, User } from "firebase/auth";

export async function readPlanningStream(
  response: Response,
  onProgress: (stage: PlanningStage) => void,
  onPreview?: (days: PlanningPreview[]) => void,
  signal?: AbortSignal,
) {
  const reader = response.body?.getReader();
  if (!reader)
    throw new ApiError("The connection closed before your trip was ready. Please try again.");
  const decoder = new TextDecoder();
  let buffer = "";
  let result: { itinerary: ReturnType<typeof itinerarySchema.parse> } | undefined;
  let bytes = 0;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  function line(text: string) {
    if (!text.trim()) return;
    const event = JSON.parse(text);
    if (event.type === "progress" && planningStages.includes(event.stage)) onProgress(event.stage);
    else if (event.type === "preview") {
      const days = planningPreviewSchema.array().max(14).parse(event.days);
      if (new Set(days.map((day) => day.date)).size !== days.length)
        throw new ApiError("The trip preview was interrupted. Please try again.");
      onPreview?.(days);
    } else if (event.type === "result")
      result = { itinerary: itinerarySchema.parse(event.itinerary) };
    else if (event.type === "error")
      throw new ApiError(
        event.error?.message ?? "Your trip couldn't be completed. Please try again.",
        event.error?.code,
        event.status,
        event.error?.fields,
        event.error?.retryable,
      );
  }
  try {
    signal?.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1024 * 1024)
        throw new ApiError("This trip response was too large. Try fewer days.");
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        line(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (result) return result;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) line(buffer);
    if (!result)
      throw new ApiError(
        "The connection closed before your trip was ready. Your preferences are kept here. Please try again.",
      );
    return result;
  } catch (error) {
    if (
      error instanceof ApiError ||
      (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))
    )
      throw error;
    throw new ApiError(
      "The trip response was interrupted. Your preferences are kept here. Please try again.",
      "RESPONSE",
    );
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export class ApiError extends Error {
  constructor(
    message: string,
    public code = "NETWORK",
    public status = 0,
    public fields: Record<string, string> = {},
    public retryable = true,
  ) {
    super(message);
  }
}
export async function api<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
    timeout?: number;
    onProgress?: (stage: PlanningStage) => void;
    onPreview?: (days: PlanningPreview[]) => void;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  headers.Accept = options.onProgress ? "application/x-ndjson" : "application/json";
  headers["X-Voyager-Timezone"] = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let auth: Auth | undefined;
  let user: User | null = null;
  try {
    const timeout =
      options.timeout ?? (path.startsWith("planner/") ? planningClientTimeout : 110000);
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)])
      : AbortSignal.timeout(timeout);
    if (process.env.NEXT_PUBLIC_APP_MODE === "connected") {
      const { firebaseAuth } = await import("./firebase");
      auth = firebaseAuth();
      await auth.authStateReady();
      user = auth.currentUser;
      if (user) headers.Authorization = `Bearer ${await user.getIdToken()}`;
    }
    const send = () =>
      fetch(`/api/${path}`, {
        method: options.method ?? "GET",
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal,
        credentials: "same-origin",
        cache: "no-store",
      });
    for (let attempt = 0; ; attempt++) {
      const response = await send();
      if (
        response.ok &&
        options.onProgress &&
        response.headers.get("Content-Type")?.includes("application/x-ndjson")
      )
        return (await readPlanningStream(
          response,
          options.onProgress,
          options.onPreview,
          signal,
        )) as T;
      const data = await response.json();
      if (response.ok) return data as T;
      if (response.status === 401 && user && auth?.currentUser === user) {
        if (data.error?.code === "TOKEN_EXPIRED" && attempt === 0) {
          const token = await user.getIdToken(true);
          if (auth.currentUser !== user)
            throw new ApiError(
              "Your account changed. Please try again with your current account.",
              "SESSION_CHANGED",
              409,
              {},
              false,
            );
          headers.Authorization = `Bearer ${token}`;
          continue;
        }
        if (["TOKEN_EXPIRED", "SESSION_EXPIRED"].includes(data.error?.code)) {
          await auth.signOut();
          throw new ApiError(
            "Your session expired. Sign in again to continue; your current draft is still here.",
            "SESSION_EXPIRED",
            401,
            {},
            false,
          );
        }
      }
      throw new ApiError(
        data.error?.message ?? "That request couldn't be completed. Please try again.",
        data.error?.code,
        response.status,
        data.error?.fields,
        data.error?.retryable,
      );
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof Error && "code" in error) {
      const code = String(error.code);
      if (
        [
          "auth/user-token-expired",
          "auth/invalid-user-token",
          "auth/user-disabled",
          "auth/user-not-found",
        ].includes(code)
      ) {
        if (user && auth?.currentUser === user) await auth.signOut();
        throw new ApiError(readableError(error), "SESSION_EXPIRED", 401, {}, false);
      }
      if (code.startsWith("auth/")) throw error;
    }
    if (options.signal?.aborted) throw error;
    if (error instanceof Error && error.name === "TimeoutError")
      throw new ApiError(
        "This is taking longer than expected. Your draft is kept here. Check the latest saved trip before retrying.",
        "TIMEOUT",
      );
    throw new ApiError(
      "Couldn't reach Voyager. Check your connection and try again. Your current work is kept here.",
    );
  }
}
export function readableError(error: unknown) {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && "code" in error) {
    const code = String(error.code);
    const messages: Record<string, string> = {
      "auth/invalid-credential": "The email or password doesn't match. Check them and try again.",
      "auth/email-already-in-use": "An account already uses this email. Sign in instead.",
      "auth/weak-password": "Choose a stronger password with at least 8 characters.",
      "auth/too-many-requests": "There have been too many attempts. Wait a moment and try again.",
      "auth/network-request-failed":
        "Couldn't reach account services. Check your connection and try again.",
      "auth/requires-recent-login":
        "Sign in again before changing your password. Your trip is still here.",
      "auth/wrong-password": "Your current password doesn't match. Try again.",
      "auth/invalid-api-key":
        "Account services aren't connected yet. Ask the app owner to finish setup.",
      "auth/user-token-expired":
        "Your session expired. Sign in again to continue; your current draft is still here.",
      "auth/invalid-user-token":
        "Your session expired. Sign in again to continue; your current draft is still here.",
      "auth/user-not-found":
        "Your session expired. Sign in again to continue; your current draft is still here.",
      "auth/user-disabled": "This account is disabled. Contact the app owner for help.",
    };
    return messages[code] ?? "Account services couldn't complete that request. Please try again.";
  }
  return error instanceof Error ? error.message : "Something went wrong. Please try again.";
}
