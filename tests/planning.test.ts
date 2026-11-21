import { describe, expect, it } from "vitest";
import { dateAfter, planningInputSchema, todayInZone } from "@/lib/domain/planning";
import { tripInputSchema } from "@/lib/domain/schema";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import { readPlanningStream } from "@/lib/client/api";
import { parseChatResponse } from "@/lib/server/http";

const frame = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
describe("planning dates and budget validation", () => {
  it("enforces today and an inclusive 14-day range without invalidating old saved inputs", () => {
    const past = { ...defaultTripInput(), startDate: "2020-01-01", endDate: "2020-01-02" };
    expect(tripInputSchema.safeParse(past).success).toBe(true);
    expect(planningInputSchema("2026-11-21").safeParse(past).success).toBe(false);
    const input = {
      ...defaultTripInput(),
      startDate: "2026-11-21",
      endDate: dateAfter("2026-11-21", 13),
    };
    expect(planningInputSchema("2026-11-21").safeParse(input).success).toBe(true);
    expect(
      planningInputSchema("2026-11-21").safeParse({
        ...input,
        endDate: dateAfter(input.startDate, 14),
      }).success,
    ).toBe(false);
    expect(dateAfter("2028-02-28", 2)).toBe("2028-03-01");
  });
  it("uses the browser time zone at UTC date boundaries", () => {
    const now = new Date("2026-11-21T02:00:00Z");
    expect(todayInZone("America/Chicago", now)).toBe("2026-11-20");
    expect(todayInZone("Asia/Tokyo", now)).toBe("2026-11-21");
    expect(todayInZone("invalid", now)).toBe("2026-11-21");
  });
  it("gives an empty budget a useful message", () => {
    const result = tripInputSchema.safeParse({ ...defaultTripInput(), budget: NaN });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues.find((issue) => issue.path[0] === "budget")?.message).toBe(
        "Enter a budget amount.",
      );
  });
});
describe("OpenRouter streaming protocol", () => {
  it("ignores keepalives and joins content deltas", () => {
    const text =
      ": OPENROUTER PROCESSING\r\n\r\n" + frame('{"city":') + frame('"東京"}') + "data: [DONE]\n\n";
    expect(parseChatResponse(text)).toMatchObject({
      choices: [{ message: { content: '{"city":"東京"}' } }],
    });
  });
  it("rejects interrupted and truncated outputs instead of accepting partial JSON", () => {
    expect(() => parseChatResponse(frame("partial"))).toThrow("incomplete_stream");
    expect(() =>
      parseChatResponse(frame("partial") + 'data: {"choices":[{"finish_reason":"length"}]}\n'),
    ).toThrow("output_truncated");
    expect(() => parseChatResponse("<html>bad gateway</html>")).toThrow("invalid_stream_frame");
  });
});
describe("browser generation stream", () => {
  it("delivers provisional days, clears repaired previews, and returns only a final validated itinerary", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = () => {};
    const itinerary = makeDemoTrip(defaultTripInput())!;
    let previewed!: () => void;
    const first = new Promise<void>((resolve) => {
      previewed = resolve;
    });
    const days: unknown[] = [];
    const result = readPlanningStream(
      new Response(
        new ReadableStream({
          start(value) {
            controller = value;
          },
          cancel,
        }),
      ),
      () => {},
      (preview) => {
        days.push(preview);
        previewed();
      },
    );
    const send = (event: unknown) =>
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`));
    const preview = {
      date: itinerary.days[0].date,
      title: "One day",
      stops: [{ name: "A museum", startTime: "09:00" }],
    };
    send({ type: "preview", days: [preview] });
    await first;
    expect(days).toEqual([[preview]]);
    send({ type: "preview", days: [] });
    send({ type: "result", itinerary });
    await expect(result).resolves.toEqual({ itinerary });
    expect(days).toEqual([[preview], []]);
  });
  it("rejects malformed previews with a readable error", async () => {
    await expect(
      readPlanningStream(
        new Response('{"type":"preview","days":[{"title":"missing fields"}]}\n'),
        () => {},
      ),
    ).rejects.toMatchObject({
      code: "RESPONSE",
      message: expect.stringContaining("preferences are kept"),
    });
  });
  it("handles split UTF-8 frames, real stage changes, and one completed trip", async () => {
    const itinerary = makeDemoTrip(defaultTripInput())!;
    const bytes = new TextEncoder().encode(
      [
        { type: "progress", stage: "finding_places" },
        { type: "ping" },
        { type: "progress", stage: "planning_days" },
        { type: "progress", stage: "checking_plan" },
        { type: "result", itinerary },
      ]
        .map((value) => JSON.stringify(value))
        .join("\n"),
    );
    const response = new Response(
      new ReadableStream({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
          controller.close();
        },
      }),
    );
    const stages: string[] = [];
    expect((await readPlanningStream(response, (stage) => stages.push(stage))).itinerary).toEqual(
      itinerary,
    );
    expect(stages).toEqual(["finding_places", "planning_days", "checking_plan"]);
  });
  it("reports streamed errors and missing results without returning a partial trip", async () => {
    await expect(
      readPlanningStream(
        new Response(
          '{"type":"error","status":504,"error":{"code":"PROVIDER_TIMEOUT","message":"Try fewer days."}}\n',
        ),
        () => {},
      ),
    ).rejects.toMatchObject({ code: "PROVIDER_TIMEOUT", status: 504, message: "Try fewer days." });
    await expect(
      readPlanningStream(new Response('{"type":"progress","stage":"planning_days"}\n'), () => {}),
    ).rejects.toThrow("connection closed");
  });
});
