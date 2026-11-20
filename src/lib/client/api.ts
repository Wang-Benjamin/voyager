"use client";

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
  options: { method?: string; body?: unknown; signal?: AbortSignal; timeout?: number } = {},
): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (process.env.NEXT_PUBLIC_APP_MODE === "connected") {
    const { firebaseAuth } = await import("./firebase");
    const user = firebaseAuth().currentUser;
    if (user) headers.Authorization = `Bearer ${await user.getIdToken()}`;
  }
  try {
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeout ?? 110000)])
      : AbortSignal.timeout(options.timeout ?? 110000);
    const response = await fetch(`/api/${path}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal,
      credentials: "same-origin",
      cache: "no-store",
    });
    const data = await response.json();
    if (!response.ok)
      throw new ApiError(
        data.error?.message ?? "That request couldn't be completed. Please try again.",
        data.error?.code,
        response.status,
        data.error?.fields,
        data.error?.retryable,
      );
    return data as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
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
    };
    return messages[code] ?? "Account services couldn't complete that request. Please try again.";
  }
  return error instanceof Error ? error.message : "Something went wrong. Please try again.";
}
