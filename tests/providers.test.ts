import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { defaultTripInput, makeDemoTrip, demoCandidates } from "@/lib/domain/demo";
import { tripDates } from "@/lib/domain/schema";
import { generateTrip, reviseTrip } from "@/lib/server/planner";
import { googleDetails } from "@/lib/server/google";
import { retrievePlaces } from "@/lib/server/places";
import { consumeQuota } from "@/lib/server/quotas";

vi.mock("@/lib/server/places", () => ({ retrievePlaces: vi.fn() }));
vi.mock("@/lib/server/quotas", () => ({ consumeQuota: vi.fn() }));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("OPENROUTER_API_KEY", "test-only-placeholder-key");
  vi.stubEnv("OPENROUTER_MODEL", "inclusionai/ling-3.2-flash:free");
  vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", "test-only-placeholder-key");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  vi.mocked(consumeQuota).mockClear();
  const data = demoCandidates("Lisbon")!;
  vi.mocked(retrievePlaces).mockResolvedValue({ ...data, center: data.candidates[0].location! });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function response(content: unknown) {
  return new Response(
    JSON.stringify({
      choices: [
        { message: { content: typeof content === "string" ? content : JSON.stringify(content) } },
      ],
      model: "test/free",
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}
function validOutput() {
  return {
    clarification: null,
    limitations: ["Verify hours before traveling."],
    days: tripDates(defaultTripInput().startDate, defaultTripInput().endDate).map((date) => ({
      date,
      title: "An easy day",
      activities: [
        {
          candidateId: "p1",
          description: "A suggested stop.",
          startTime: "09:00",
          duration: 60,
          cost: null,
          costBasis: "person",
        },
      ],
    })),
  };
}
describe("bounded LLM inference", () => {
  it("generates a validated itinerary from an HTTP 200 SSE response with keepalives", async () => {
    const content = JSON.stringify(validOutput());
    fetchMock.mockImplementation(
      async () =>
        new Response(
          ": OPENROUTER PROCESSING\n\n" +
            content
              .match(/.{1,120}/gs)!
              .map(
                (part) =>
                  `data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`,
              )
              .join("") +
            "data: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } },
        ),
    );
    const stages: string[] = [];
    const result = await generateTrip(defaultTripInput(), {
      onProgress: (stage) => stages.push(stage),
    });
    expect(result.days).toHaveLength(3);
    expect(stages).toEqual(["finding_places", "planning_days", "checking_plan"]);
    expect(JSON.parse(fetchMock.mock.calls[0][1]!.body as string).stream).toBe(true);
    expect(new Headers(fetchMock.mock.calls[0][1]!.headers).get("Accept")).toBe(
      "text/event-stream",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("requires free, schema-capable, no-retention routing and source IDs", async () => {
    fetchMock.mockResolvedValue(response(validOutput()));
    const result = await generateTrip(defaultTripInput());
    expect(result.days).toHaveLength(3);
    expect(result.days[0].activities[0].costStatus).toBe("unknown");
    const input = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(input.model).toBe("inclusionai/ling-3.2-flash:free");
    expect(input.provider).toMatchObject({
      require_parameters: true,
      data_collection: "deny",
      zdr: true,
      max_price: { prompt: 0, completion: 0 },
      sort: "throughput",
    });
    expect(input.reasoning).toEqual({ enabled: false });
    expect(input.max_tokens).toBeLessThan(4000);
    const prompt = JSON.parse(input.messages[1].content);
    expect(prompt.candidates[0].id).toBe("p1");
    expect(prompt.candidates[0]).not.toHaveProperty("address");
    expect(result.days[0].activities[0].placeId).toBe(demoCandidates("Lisbon")!.candidates[0].id);
    expect(input.response_format.type).toBe("json_schema");
    expect(consumeQuota).toHaveBeenCalledWith("llm", 40);
  });
  it("previews completed days before the full response and logs timing without private input", async () => {
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(value) {
            upstream = value;
          },
        }),
      ),
    );
    let previewed!: () => void;
    const firstPreview = new Promise<void>((resolve) => {
      previewed = resolve;
    });
    const previews: unknown[] = [];
    let complete = false;
    const generation = generateTrip(
      { ...defaultTripInput(), notes: "confidential-family-note" },
      {
        requestId: "test-request",
        onPreview(days) {
          previews.push(days);
          previewed();
        },
      },
    ).then((result) => {
      complete = true;
      return result;
    });
    const output = JSON.stringify(validOutput());
    const split = output.indexOf('},{"date"') + 1;
    const send = (part: string) =>
      upstream.enqueue(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ model: "test/free", choices: [{ delta: { content: part } }] })}\n\n`,
        ),
      );
    send(output.slice(0, split));
    await firstPreview;
    expect(complete).toBe(false);
    expect(previews[0]).toMatchObject([
      {
        date: defaultTripInput().startDate,
        stops: [{ name: demoCandidates("Lisbon")!.candidates[0].name }],
      },
    ]);
    send(output.slice(split));
    upstream.enqueue(
      new TextEncoder().encode(
        'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":50}}\n\ndata: [DONE]\n\n',
      ),
    );
    await expect(generation).resolves.toHaveProperty("schemaVersion", 1);
    const logs = vi.mocked(console.info).mock.calls.map(([value]) => JSON.parse(value));
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "llm_request_completed",
        model: "test/free",
        firstContentMs: expect.any(Number),
        promptTokens: 100,
        completionTokens: 50,
      }),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "itinerary_generation_completed",
        stages: expect.objectContaining({
          finding_places: expect.any(Number),
          planning_days: expect.any(Number),
        }),
      }),
    );
    expect(JSON.stringify(logs)).not.toContain("confidential-family-note");
  });
  it("clears provisional days before a repair and scopes revision context to selected dates", async () => {
    const trip = makeDemoTrip(defaultTripInput())!;
    const output = validOutput();
    output.days = output.days.slice(0, 1);
    const invalid = { ...output, limitations: Array(5).fill("too many limitations") };
    fetchMock.mockResolvedValueOnce(response(invalid)).mockResolvedValueOnce(response(output));
    const previews: unknown[] = [];
    await expect(
      generateTrip(
        { ...defaultTripInput(), endDate: defaultTripInput().startDate },
        {
          onPreview(days) {
            previews.push(days);
          },
        },
      ),
    ).resolves.toHaveProperty("schemaVersion", 1);
    expect(previews).toContainEqual([]);
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(response(output));
    await reviseTrip(trip, [trip.days[0].id], "More museums please");
    const prompt = JSON.parse(
      JSON.parse(fetchMock.mock.calls[0][1]!.body as string).messages[1].content,
    );
    expect(prompt.currentItinerary.days).toHaveLength(1);
    expect(prompt.currentItinerary.days[0].date).toBe(trip.days[0].date);
  });
  it("repairs malformed output once and never enters an unbounded loop", async () => {
    fetchMock
      .mockResolvedValueOnce(response("not-json"))
      .mockResolvedValueOnce(response(validOutput()));
    await expect(generateTrip(defaultTripInput())).resolves.toHaveProperty("schemaVersion", 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => response("not-json"));
    await expect(generateTrip(defaultTripInput())).rejects.toMatchObject({
      code: "GENERATION_INVALID",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("rejects fabricated venues without changing the current trip", async () => {
    const trip = makeDemoTrip(defaultTripInput())!;
    const before = structuredClone(trip);
    const output = validOutput();
    output.days = output.days.slice(0, 1);
    output.days[0].activities[0].candidateId = "invented-venue";
    fetchMock.mockImplementation(async () => response(output));
    await expect(reviseTrip(trip, [trip.days[0].id], "More museums please")).rejects.toMatchObject({
      code: "GENERATION_INVALID",
    });
    expect(trip).toEqual(before);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("rejects paid model configuration and preserves explicit quota errors", async () => {
    vi.stubEnv("OPENROUTER_MODEL", "paid/model");
    await expect(generateTrip(defaultTripInput())).rejects.toMatchObject({
      code: "FREE_MODEL_REQUIRED",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.stubEnv("OPENROUTER_MODEL", "inclusionai/ling-3.2-flash:free");
    fetchMock.mockResolvedValue(new Response("{}", { status: 429 }));
    await expect(generateTrip(defaultTripInput())).rejects.toMatchObject({
      code: "PROVIDER_LIMIT",
      status: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
describe("Google enrichment", () => {
  it("rejects malformed provider data with a readable retryable error", async () => {
    const activity = makeDemoTrip(defaultTripInput())!.days[0].activities[0];
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ rating: "excellent", reviews: {} })));
    await expect(
      googleDetails({ ...activity, googlePlaceId: "test_place" }, true),
    ).rejects.toMatchObject({
      code: "PLACE_DATA_INVALID",
      status: 502,
      retryable: true,
    });
  });
  it("uses restricted field masks and requests reviews only when selected", async () => {
    const activity = makeDemoTrip(defaultTripInput())!.days[0].activities[0];
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            places: [
              {
                id: "test_place",
                displayName: { text: activity.name },
                location: { latitude: activity.location!.lat, longitude: activity.location!.lng },
              },
            ],
          }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "test_place", rating: 4.5, userRatingCount: 20 })),
      );
    const result = await googleDetails(activity, false);
    expect(result.rating).toBe(4.5);
    const headers = new Headers(fetchMock.mock.calls[1][1]!.headers);
    expect(headers.get("X-Goog-FieldMask")).toContain("rating");
    expect(headers.get("X-Goog-FieldMask")).not.toContain("reviews");
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: "test_place", reviews: [] })));
    await googleDetails({ ...activity, googlePlaceId: "test_place" }, true);
    expect(new Headers(fetchMock.mock.calls[0][1]!.headers).get("X-Goog-FieldMask")).toContain(
      "reviews",
    );
    expect(consumeQuota).toHaveBeenCalledWith("google_reviews", 700, "month");
  });
});
