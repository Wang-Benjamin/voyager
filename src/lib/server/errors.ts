import "server-only";
import { ZodError } from "zod";

export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public retryable = false,
    public fields?: Record<string, string>,
  ) {
    super(message);
    this.name = "AppError";
  }
}
export function errorResponse(error: unknown, requestId: string) {
  if (error instanceof ZodError) {
    const fields: Record<string, string> = {};
    for (const issue of error.issues) fields[issue.path.join(".")] ??= issue.message;
    return Response.json(
      {
        error: {
          code: "VALIDATION",
          message: "Check the highlighted information and try again.",
          retryable: false,
          fields,
          requestId,
        },
      },
      { status: 400 },
    );
  }
  if (error instanceof AppError)
    return Response.json(
      {
        error: {
          code: error.code,
          message: error.message,
          retryable: error.retryable,
          fields: error.fields,
          requestId,
        },
      },
      { status: error.status },
    );
  console.error(
    JSON.stringify({
      event: "request_failed",
      requestId,
      type: error instanceof Error ? error.name : "Unknown",
    }),
  );
  return Response.json(
    {
      error: {
        code: "UNAVAILABLE",
        message:
          "We couldn't complete that request. Your current trip is unchanged. Please try again.",
        retryable: true,
        requestId,
      },
    },
    { status: 503 },
  );
}
