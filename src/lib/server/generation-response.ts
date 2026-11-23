import "server-only";
import { type TripInput } from "../domain/schema";
import { generateTrip } from "./planner";
import { errorResponse } from "./errors";

export function generationResponse(
  input: TripInput,
  requestId: string,
  signal: AbortSignal,
  privateValues: string[] = [],
) {
  const cancellation = new AbortController();
  const generationSignal = AbortSignal.any([signal, cancellation.signal]);
  let active = true;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      const send = (event: unknown) => {
        if (active) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      const heartbeat = setInterval(() => send({ type: "ping" }), 10000);
      void (async () => {
        try {
          const itinerary = await generateTrip(input, {
            requestId,
            privateValues,
            signal: generationSignal,
            onProgress: (stage) => send({ type: "progress", stage }),
            onPreview: (days) => send({ type: "preview", days }),
          });
          send({ type: "result", itinerary });
        } catch (error) {
          if (!generationSignal.aborted) {
            const response = errorResponse(error, requestId);
            send({ type: "error", status: response.status, ...(await response.json()) });
          }
        } finally {
          clearInterval(heartbeat);
          if (active) {
            active = false;
            controller.close();
          }
        }
      })();
    },
    cancel() {
      active = false;
      cancellation.abort();
    },
  });
  return new Response(body, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no" },
  });
}
