import "server-only";
import { AppError } from "./errors";

export async function providerJson<T>(
  url: string,
  options: RequestInit = {},
  timeout = 12000,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(timeout),
      cache: "no-store",
      redirect: "error",
    });
  } catch (error) {
    if (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))
      throw new AppError(
        504,
        "PROVIDER_TIMEOUT",
        "The travel service took too long. Your trip is unchanged. Try again in a moment.",
        true,
      );
    throw new AppError(
      502,
      "PROVIDER_UNAVAILABLE",
      "The travel service is unavailable right now. Please try again later.",
      true,
    );
  }
  if (!response.ok) {
    if (response.status === 429)
      throw new AppError(
        429,
        "PROVIDER_LIMIT",
        "The travel service is busy or its free allowance is used up. Keep editing your trip and try again later.",
        true,
      );
    if ([401, 403, 402].includes(response.status))
      throw new AppError(
        503,
        "PROVIDER_SETUP",
        "This service isn't ready yet. The app owner needs to check its configuration.",
      );
    throw new AppError(
      502,
      "PROVIDER_FAILED",
      "The travel service couldn't complete this request. Please try again.",
      true,
    );
  }
  try {
    return (await response.json()) as T;
  } catch {
    throw new AppError(
      502,
      "PROVIDER_RESPONSE",
      "The travel service returned an unreadable response. Please try again.",
      true,
    );
  }
}
