import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { defaultTripInput, makeDemoTrip, demoCandidates } from "@/lib/domain/demo";
import { tripDates } from "@/lib/domain/schema";
import { dateAfter } from "@/lib/domain/planning";
import { activityCostLabel, toMinor } from "@/lib/domain/itinerary";
import { generateTrip, reviseTrip } from "@/lib/server/planner";
import { googleDetails } from "@/lib/server/google";
import { retrievePlaces } from "@/lib/server/places";
import { consumePlanningQuota, consumeQuota } from "@/lib/server/quotas";
import { AppError } from "@/lib/server/errors";
import { planningModels, coolDownModel } from "@/lib/server/planning-models";
import { enrichMissingPrices } from "@/lib/server/price-estimates";

vi.mock("@/lib/server/places", () => ({ retrievePlaces: vi.fn() }));
vi.mock("@/lib/server/price-estimates", () => ({ enrichMissingPrices: vi.fn() }));
vi.mock("@/lib/server/official-ticket-enrichment", () => ({
  enrichOfficialTicketPrices: vi.fn(async (trip) => trip),
}));
vi.mock("@/lib/server/quotas", () => ({ consumeQuota: vi.fn(), consumePlanningQuota: vi.fn() }));
vi.mock("@/lib/server/planning-models", () => ({
  planningModels: vi.fn(),
  coolDownModel: vi.fn(),
}));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("OPENROUTER_API_KEY", "test-only-placeholder-key");
  vi.stubEnv("OPENROUTER_MODEL", "openrouter/free");
  vi.stubEnv("OPENROUTER_REQUIRE_ZDR", "false");
  vi.stubEnv("OPENROUTER_FALLBACK_MODELS", "");
  vi.stubEnv("LLM_MAX_429_RETRIES", "0");
  vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", "test-only-placeholder-key");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  vi.mocked(enrichMissingPrices)
    .mockReset()
    .mockImplementation(async (trip) => trip);
  vi.mocked(consumePlanningQuota).mockReset().mockResolvedValue(undefined);
  vi.mocked(planningModels)
    .mockReset()
    .mockImplementation(async (models) =>
      models.map((id) => ({
        id: id === "openrouter/free" ? "test/fast:free" : id,
        maxTokens: 8192,
        reasoning: { exclude: true as const, enabled: false as const },
        temperature: 0.3,
      })),
    );
  const data = demoCandidates("Lisbon")!;
  vi.mocked(retrievePlaces).mockResolvedValue({ ...data, center: data.candidates[0].location! });
});
afterEach(() => {
  vi.useRealTimers();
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
function outputForDates(dates: string[]) {
  const output = validOutput();
  return { ...output, days: dates.map((date) => ({ ...structuredClone(output.days[0]), date })) };
}
function truncatedResponse(maxTokens: number, content = "") {
  return new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n` +
      'data: {"choices":[{"finish_reason":"length"}]}\n\n' +
      `data: ${JSON.stringify({ choices: [], usage: { completion_tokens: maxTokens, completion_tokens_details: { reasoning_tokens: maxTokens - 200 } } })}\n\n` +
      "data: [DONE]\n\n",
  );
}
function revisionOutput(dates: string[], museumId = "p5") {
  const output = outputForDates(dates);
  return {
    kind: "proposal",
    message: null,
    limitations: output.limitations,
    days: output.days.map((day) => ({
      ...day,
      conditions: { fixedStops: [], firstStart: null, walkingSubject: null, lessWalking: false },
      activities: day.activities.map((activity) => ({
        ...activity,
        target: null,
        startTime: "21:00",
        candidateId: museumId,
      })),
    })),
  };
}
async function reviseStrict(input = defaultTripInput()) {
  const trip = makeDemoTrip(input)!;
  const result = await reviseTrip(
    trip,
    trip.days.map((day) => day.id),
    "More museums please",
  );
  if (result.kind !== "proposal") throw new Error("Expected a proposal");
  return result.proposal;
}
describe("bounded LLM inference", () => {
  it("preserves explicit free admission from fallback places without requesting an AI allowance", async () => {
    const original = demoCandidates("Lisbon")!;
    const candidates = original.candidates.map((candidate) => ({
      ...candidate,
      priceLevel: "PRICE_LEVEL_FREE" as const,
      source: { ...candidate.source, provider: "geoapify" as const },
    }));
    vi.mocked(retrievePlaces).mockResolvedValue({
      ...original,
      candidates,
      center: candidates[0].location!,
    });
    fetchMock.mockResolvedValue(response(validOutput()));
    const result = await generateTrip(defaultTripInput());
    const activity = result.days[0].activities[0];
    expect(activity).toMatchObject({ cost: 0, costStatus: "source" });
    expect(activityCostLabel(activity, result.input.travelers, result.input.currency)).toBe("Free");
    expect(activity.priceEstimate).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
    const request = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    const prompt = JSON.parse(request.messages[1].content);
    expect(
      prompt.candidates.every(
        (place: { needsPriceEstimate: boolean }) => !place.needsPriceEstimate,
      ),
    ).toBe(true);
  });
  it("finalizes the primary stops and all alternatives before the separate price pass", async () => {
    const input = defaultTripInput();
    const original = demoCandidates("Lisbon")!;
    const candidates = Array.from({ length: 4 }, (_, index) => ({
      ...original.candidates[0],
      id: `verified-${index}`,
      googlePlaceId: `verified-${index}`,
      name: `Verified venue ${index}`,
      category: "culture" as const,
      hours: null,
      costRange: index === 3 ? { min: 2000, max: 3000, currency: input.currency } : null,
      source: {
        ...original.candidates[0].source,
        provider: "google" as const,
        id: `verified-${index}`,
      },
    }));
    vi.mocked(retrievePlaces).mockResolvedValue({
      ...original,
      candidates,
      center: candidates[0].location!,
    });
    const output = validOutput();
    fetchMock.mockResolvedValue(
      response({
        ...output,
        days: output.days.map((day) => ({
          ...day,
          activities: day.activities.map((activity) => ({
            ...activity,
            alternatives: ["p2", "p3", "p4"].map((candidateId) => ({
              candidateId,
              reason: "Another cultural visit for this day.",
            })),
          })),
        })),
      }),
    );
    const result = await generateTrip(input);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(retrievePlaces).toHaveBeenCalledOnce();
    const activity = result.days[0].activities[0];
    expect(activity).toMatchObject({
      placeId: "verified-0",
    });
    expect(activity.alternatives?.map((alternative) => alternative.placeId)).toEqual([
      "verified-1",
      "verified-2",
      "verified-3",
    ]);
    expect(activity.alternatives?.[0].priceEstimate).toBeUndefined();
    expect(activity.alternatives?.[2].priceEstimate).toBeUndefined();
    expect(activity.alternatives?.[2].costRange).toMatchObject({ min: 2000, max: 3000 });
    expect(enrichMissingPrices).toHaveBeenCalledOnce();
    const finalized = vi.mocked(enrichMissingPrices).mock.calls[0][0];
    expect(finalized.days[0].activities[0].alternatives).toHaveLength(3);
    const request = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(JSON.stringify(request.messages)).not.toContain("Verified venue");
    const fields =
      request.response_format.json_schema.schema.properties.days.items.properties.activities.items;
    expect(fields.required).toContain("alternatives");
    expect(fields.properties).not.toHaveProperty("estimate");
  });
  it("attaches already retrieved Google price ranges without another provider or model call", async () => {
    const original = demoCandidates("Lisbon")!;
    const candidates = original.candidates.map((candidate) => ({
      ...candidate,
      googlePlaceId: candidate.id,
      source: { ...candidate.source, provider: "google" as const },
      costRange: { min: 2000, max: 3000, currency: "USD" },
    }));
    vi.mocked(retrievePlaces).mockResolvedValue({
      ...original,
      candidates,
      center: candidates[0].location!,
    });
    fetchMock.mockResolvedValue(response(validOutput()));
    const result = await generateTrip(defaultTripInput());
    expect(result.days[0].activities[0]).toMatchObject({
      cost: null,
      costStatus: "source",
      costBasis: "person",
      costRange: { min: 2000, max: 3000, currency: "USD" },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const request = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(
      request.messages.map((message: { content: string }) => message.content).join(" "),
    ).not.toContain("costRange");
  });
  it("replaces an AI day with usable sourced stops when known Google hours make every chosen stop unavailable", async () => {
    const original = demoCandidates("Lisbon")!;
    const candidates = original.candidates.map((candidate, index) => ({
      ...candidate,
      googlePlaceId: `google-${index}`,
      source: { ...candidate.source, provider: "google" as const },
      hours: index === 0 ? [] : null,
    }));
    vi.mocked(retrievePlaces).mockResolvedValue({
      ...original,
      candidates,
      center: candidates[0].location!,
    });
    fetchMock.mockResolvedValue(response(validOutput()));
    const result = await generateTrip(defaultTripInput());
    expect(result.days.every((day) => day.activities.length > 0)).toBe(true);
    expect(
      result.days
        .flatMap((day) => day.activities)
        .every((activity) => activity.placeId !== candidates[0].id),
    ).toBe(true);
    expect(
      result.days
        .flatMap((day) => day.activities)
        .every((activity) => activity.googlePlaceId && activity.cost === null),
    ).toBe(true);
  });

  it("switches models after one unsuccessful schema repair and bounds repeated invalid outputs", async () => {
    vi.mocked(planningModels).mockResolvedValue([
      { id: "test/invalid:free", maxTokens: 8192 },
      { id: "test/valid:free", maxTokens: 8192 },
    ]);
    const invalid = { ...validOutput(), limitations: Array(5).fill("invalid") };
    fetchMock
      .mockResolvedValueOnce(response(invalid))
      .mockResolvedValueOnce(response(invalid))
      .mockResolvedValueOnce(response(validOutput()));
    const previews = vi.fn();
    await expect(generateTrip(defaultTripInput(), { onPreview: previews })).resolves.toMatchObject({
      generationMethod: "ai",
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetchMock.mock.calls[2][1]!.body as string).model).toBe("test/valid:free");
    expect(coolDownModel).toHaveBeenCalledWith("test/invalid:free");
    expect(previews.mock.calls.every(([days]) => days.length <= 3)).toBe(true);
    vi.mocked(planningModels).mockResolvedValue([
      { id: "test/one:free", maxTokens: 8192 },
      { id: "test/two:free", maxTokens: 8192 },
      { id: "test/three:free", maxTokens: 8192 },
    ]);
    fetchMock.mockClear().mockImplementation(async () => response("invalid JSON"));
    await expect(generateTrip(defaultTripInput())).resolves.toMatchObject({
      generationMethod: "basic",
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
  it("fails over after a first-content timeout and applies each model's own capabilities", async () => {
    vi.useFakeTimers();
    vi.stubEnv("LLM_FIRST_CONTENT_TIMEOUT_MS", "20");
    vi.mocked(planningModels).mockResolvedValue([
      { id: "test/slow:free", maxTokens: 4096, reasoning: { enabled: false, exclude: true } },
      { id: "test/plain:free", maxTokens: 8192 },
    ]);
    const cancel = vi.fn();
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(": OPENROUTER PROCESSING\n\n"));
            },
            cancel,
          }),
        ),
      )
      .mockResolvedValueOnce(response(validOutput()));
    const result = generateTrip(defaultTripInput());
    await vi.advanceTimersByTimeAsync(21);
    await expect(result).resolves.toMatchObject({ generationMethod: "ai" });
    const bodies = fetchMock.mock.calls.map(([, options]) => JSON.parse(options!.body as string));
    expect(bodies.map((body) => body.model)).toEqual(["test/slow:free", "test/plain:free"]);
    expect(bodies[0].reasoning).toEqual({ enabled: false, exclude: true });
    expect(bodies[0].max_tokens).toBeLessThanOrEqual(4096);
    expect(bodies[1]).not.toHaveProperty("reasoning");
    expect(bodies[1]).not.toHaveProperty("temperature");
    expect(cancel).toHaveBeenCalledOnce();
    expect(coolDownModel).toHaveBeenCalledWith("test/slow:free");
    expect(consumePlanningQuota).toHaveBeenCalledTimes(2);
    expect(vi.mocked(console.info).mock.calls.map(([entry]) => JSON.parse(entry))).toContainEqual(
      expect.objectContaining({
        event: "llm_request_completed",
        requestedModel: "test/slow:free",
        timeoutPhase: "first_content",
        bodyBytes: expect.any(Number),
        keepaliveFrames: 1,
        headersMs: expect.any(Number),
        firstByteMs: expect.any(Number),
      }),
    );
  });
  it("tries alternative eligible models after a privacy rejection without relaxing provider policy", async () => {
    vi.mocked(planningModels).mockResolvedValue([
      { id: "test/blocked:free", maxTokens: 8192 },
      { id: "test/available:free", maxTokens: 8192 },
    ]);
    fetchMock
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 404, message: "No endpoints found matching your data policy" } },
          { status: 404 },
        ),
      )
      .mockResolvedValueOnce(response(validOutput()));
    await expect(generateTrip(defaultTripInput())).resolves.toMatchObject({
      generationMethod: "ai",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, options] of fetchMock.mock.calls)
      expect(JSON.parse(options!.body as string).provider).toMatchObject({
        data_collection: "allow",
        zdr: false,
        max_price: { prompt: 0, completion: 0 },
      });
  });
  it("does not fail over after partial content; it clears previews and returns an honest complete basic plan", async () => {
    vi.useFakeTimers();
    vi.stubEnv("LLM_IDLE_TIMEOUT_MS", "20");
    vi.mocked(planningModels).mockResolvedValue([
      { id: "test/interrupted:free", maxTokens: 8192 },
      { id: "test/unused:free", maxTokens: 8192 },
    ]);
    const partial =
      JSON.stringify(outputForDates([defaultTripInput().startDate])).slice(0, -2) + ",";
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: partial } }] })}\n\n`,
              ),
            );
          },
        }),
      ),
    );
    const previews = vi.fn();
    const result = generateTrip(defaultTripInput(), { onPreview: previews });
    await vi.advanceTimersByTimeAsync(21);
    const trip = await result;
    expect(trip.generationMethod).toBe("basic");
    expect(trip.days).toHaveLength(3);
    expect(
      trip.days.every((day) =>
        day.activities.every(
          (activity) => activity.cost === null && activity.sources[0].id === activity.placeId,
        ),
      ),
    ).toBe(true);
    expect(previews.mock.calls.at(-1)?.[0]).toEqual([]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
  it("uses no inference quota when no suitable model exists and never falls back after user cancellation", async () => {
    vi.mocked(planningModels).mockRejectedValue(
      new AppError(503, "AI_MODELS_UNAVAILABLE", "No eligible free model"),
    );
    const trip = await generateTrip(defaultTripInput());
    expect(trip.generationMethod).toBe("basic");
    expect(trip.limitations.join(" ")).toContain("Free-text requests have not been interpreted");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(consumePlanningQuota).not.toHaveBeenCalled();
    const controller = new AbortController();
    controller.abort();
    await expect(
      generateTrip(defaultTripInput(), { signal: controller.signal }),
    ).rejects.toHaveProperty("name", "AbortError");
  });
  it("does not retry or route around a reported account daily limit", async () => {
    vi.stubEnv("LLM_MAX_429_RETRIES", "2");
    vi.mocked(planningModels).mockResolvedValue([
      { id: "test/one:free", maxTokens: 8192 },
      { id: "test/two:free", maxTokens: 8192 },
    ]);
    fetchMock.mockResolvedValue(
      Response.json(
        { error: { code: 429, message: "Free model daily limit reached" } },
        { status: 429 },
      ),
    );
    await expect(generateTrip(defaultTripInput())).resolves.toMatchObject({
      generationMethod: "basic",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
  it("keeps the same total deadline across batches and cancels the active provider stream", async () => {
    vi.useFakeTimers();
    vi.stubEnv("LLM_TOTAL_TIMEOUT_MS", "11000");
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Total deadline", "TimeoutError")), ms);
      return controller.signal;
    });
    const cancel = vi.fn();
    fetchMock
      .mockImplementationOnce(async (_url, options) => {
        const prompt = JSON.parse(JSON.parse(options!.body as string).messages[1].content);
        await new Promise((resolve) => setTimeout(resolve, 8000));
        return response(
          revisionOutput(
            prompt.dates,
            prompt.candidates.find((p: { category: string }) => p.category === "museum").id,
          ),
        );
      })
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
    const input = { ...defaultTripInput(), endDate: dateAfter(defaultTripInput().startDate, 13) };
    const result = expect(reviseStrict(input)).rejects.toHaveProperty("code", "PROVIDER_TIMEOUT");
    await vi.advanceTimersByTimeAsync(8000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3000);
    await result;
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("shares the two 429 retries across batches instead of replenishing retries for every batch", async () => {
    vi.useFakeTimers();
    vi.stubEnv("LLM_MAX_429_RETRIES", "2");
    vi.spyOn(Math, "random").mockReturnValue(0);
    let calls = 0;
    fetchMock.mockImplementation(async (_url, options) => {
      calls++;
      if (calls % 2) return Response.json({ error: { code: 429 } }, { status: 429 });
      const prompt = JSON.parse(JSON.parse(options!.body as string).messages[1].content);
      return response(
        revisionOutput(
          prompt.dates,
          prompt.candidates.find((p: { category: string }) => p.category === "museum").id,
        ),
      );
    });
    const input = { ...defaultTripInput(), endDate: dateAfter(defaultTripInput().startDate, 13) };
    const result = expect(reviseStrict(input)).rejects.toHaveProperty("code", "PROVIDER_LIMIT");
    await vi.advanceTimersByTimeAsync(3000);
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(consumePlanningQuota).toHaveBeenCalledTimes(5);
  });
  it("keeps non-selected days intact when a revision spans multiple batches", async () => {
    const input = { ...defaultTripInput(), endDate: dateAfter(defaultTripInput().startDate, 13) };
    const trip = makeDemoTrip(input)!;
    const before = structuredClone(trip);
    const selected = [trip.days[0], trip.days[2], trip.days[4], trip.days[6]];
    fetchMock.mockImplementation(async (_url, options) => {
      const prompt = JSON.parse(JSON.parse(options!.body as string).messages[1].content);
      expect(prompt.currentItinerary.days.map((day: { date: string }) => day.date)).toEqual(
        prompt.dates,
      );
      return response(
        revisionOutput(
          prompt.dates,
          prompt.candidates.find((p: { category: string }) => p.category === "museum").id,
        ),
      );
    });
    const result = await reviseTrip(
      trip,
      selected.map((day) => day.id),
      "More museums please",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(trip).toEqual(before);
    if (result.kind !== "proposal") throw new Error(result.message);
    expect(result.proposal.days.map((day) => day.id)).toEqual(trip.days.map((day) => day.id));
    for (const day of trip.days.filter((day) => !selected.includes(day)))
      expect(result.proposal.days.find((updated) => updated.id === day.id)).toEqual(day);
    const prompts = fetchMock.mock.calls.map(([, options]) =>
      JSON.parse(JSON.parse(options!.body as string).messages[1].content),
    );
    expect(prompts.flatMap((prompt) => prompt.dates)).toEqual(selected.map((day) => day.date));
  });
  it("returns no partial itinerary when quota is exhausted after an earlier batch succeeds", async () => {
    const quotaError = new AppError(
      429,
      "QUOTA_REACHED",
      "Today's planning allowance has been used.",
    );
    vi.mocked(consumePlanningQuota)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(quotaError);
    fetchMock.mockImplementation(async (_url, options) => {
      const prompt = JSON.parse(JSON.parse(options!.body as string).messages[1].content);
      return response(outputForDates(prompt.dates));
    });
    const input = { ...defaultTripInput(), endDate: dateAfter(defaultTripInput().startDate, 13) };
    await expect(generateTrip(input)).resolves.toMatchObject({
      generationMethod: "basic",
      days: expect.arrayContaining([expect.objectContaining({ date: input.endDate })]),
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(consumePlanningQuota).toHaveBeenCalledTimes(2);
  });
  it("recovers a truncated two-day response with reasoning headroom, usage telemetry and one larger retry", async () => {
    const input = { ...defaultTripInput(), endDate: dateAfter(defaultTripInput().startDate, 1) };
    const dates = tripDates(input.startDate, input.endDate);
    const output = outputForDates(dates);
    fetchMock
      .mockImplementationOnce(async (_url, options) => {
        const body = JSON.parse(options!.body as string);
        expect(body.max_tokens).toBeGreaterThanOrEqual(2048);
        const partial = JSON.stringify(outputForDates(dates.slice(0, 1))).slice(0, -2) + ",";
        return truncatedResponse(body.max_tokens, partial);
      })
      .mockResolvedValueOnce(response(output));
    const previews: unknown[] = [];
    const result = await generateTrip(input, { onPreview: (days) => previews.push(days) });
    expect(result.days.map((day) => day.date)).toEqual(dates);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(consumePlanningQuota).toHaveBeenCalledTimes(2);
    const requests = fetchMock.mock.calls.map(([, options]) => JSON.parse(options!.body as string));
    expect(requests[1].max_tokens).toBeGreaterThan(requests[0].max_tokens);
    expect(requests[1].max_tokens).toBeLessThanOrEqual(8192);
    expect(requests[1].provider).toEqual(requests[0].provider);
    expect(requests[1].reasoning).toEqual({ exclude: true, enabled: false });
    expect(previews[0]).toHaveLength(1);
    expect(previews[1]).toEqual([]);
    expect(vi.mocked(console.info).mock.calls.map(([value]) => JSON.parse(value))).toContainEqual(
      expect.objectContaining({
        event: "llm_request_completed",
        finishReason: "length",
        completionTokens: requests[0].max_tokens,
        reasoningTokens: requests[0].max_tokens - 200,
      }),
    );
  });
  it("stops after a second truncation without blaming trip length or returning a partial itinerary", async () => {
    fetchMock.mockImplementation(async (_url, options) =>
      truncatedResponse(JSON.parse(options!.body as string).max_tokens),
    );
    await expect(generateTrip(defaultTripInput())).resolves.toMatchObject({
      generationMethod: "basic",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(consumePlanningQuota).toHaveBeenCalledTimes(2);
  });
  it.each(["EUR", "JPY"] as const)(
    "generates all 14 intensive days in bounded batches with one shared %s budget and ordered previews",
    async (currency) => {
      const input = {
        ...defaultTripInput(),
        currency,
        budget: 450.01,
        pace: "intensive" as const,
        endDate: dateAfter(defaultTripInput().startDate, 13),
      };
      const dates = tripDates(input.startDate, input.endDate);
      const notes: string[] = [];
      fetchMock.mockImplementation(async (_url, options) => {
        const body = JSON.parse(options!.body as string);
        const prompt = JSON.parse(body.messages[1].content);
        expect(prompt.dates.length).toBeLessThanOrEqual(2);
        expect(body.max_tokens).toBeLessThanOrEqual(8192);
        const output = outputForDates(prompt.dates);
        output.days.forEach((day) => {
          day.activities = Array.from({ length: 8 }, () => ({ ...day.activities[0] }));
        });
        output.limitations = Array.from(
          { length: 4 },
          (_, index) =>
            `${prompt.dates[0]} limitation ${index}: ` + "Verify suitability. ".repeat(8),
        );
        notes.push(...output.limitations);
        const content = JSON.stringify(output);
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
        );
      });
      const previews: { date: string }[][] = [];
      const result = await generateTrip(input, { onPreview: (days) => previews.push(days) });
      expect(result.input).toEqual(input);
      expect(result.days.map((day) => day.date)).toEqual(dates);
      expect(result.days.every((day) => day.activities.length === 8)).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(7);
      expect(consumePlanningQuota).toHaveBeenCalledTimes(7);
      expect(retrievePlaces).toHaveBeenCalledOnce();
      const prompts = fetchMock.mock.calls.map(([, options]) =>
        JSON.parse(JSON.parse(options!.body as string).messages[1].content),
      );
      expect(prompts.flatMap((prompt) => prompt.dates)).toEqual(dates);
      expect(
        prompts.reduce((total, prompt) => total + toMinor(prompt.input.budget, currency), 0),
      ).toBe(toMinor(input.budget, currency));
      expect(prompts.every((prompt) => prompt.input.budgetBasis === input.budgetBasis)).toBe(true);
      expect(prompts[1].previousStops.map((day: { date: string }) => day.date)).toEqual(
        dates.slice(0, 2),
      );
      expect(prompts[1].previousStops[0].count).toBe(result.days[0].activities.length);
      for (const preview of previews)
        expect(preview.map((day) => day.date)).toEqual(dates.slice(0, preview.length));
      expect(previews.at(-1)).toHaveLength(14);
      expect(result.limitations.length).toBeLessThanOrEqual(20);
      for (const note of notes) expect(result.limitations.join(" ")).toContain(note);
    },
  );
  it("retries only the failed batch and keeps earlier day previews when repairing a long trip", async () => {
    const input = { ...defaultTripInput(), endDate: dateAfter(defaultTripInput().startDate, 6) };
    let calls = 0;
    fetchMock.mockImplementation(async (_url, options) => {
      const body = JSON.parse(options!.body as string);
      const prompt = JSON.parse(body.messages[1].content);
      calls++;
      return calls === 2
        ? truncatedResponse(body.max_tokens)
        : response(outputForDates(prompt.dates));
    });
    const previews = vi.fn();
    const trip = await generateTrip(input, { onPreview: previews });
    expect(trip.days).toHaveLength(7);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const requests = fetchMock.mock.calls.map(([, options]) => JSON.parse(options!.body as string));
    expect(requests[1].messages).toEqual(requests[2].messages);
    expect(requests[2].max_tokens).toBeGreaterThanOrEqual(requests[1].max_tokens);
    expect(requests[2].max_tokens).toBeLessThanOrEqual(8192);
    expect(previews.mock.calls.some(([days]) => days.length === 3)).toBe(true);
    expect(previews.mock.calls.some(([days]) => days.length === 0)).toBe(false);
  });
  it("cancels between batches before reserving quota for more requests", async () => {
    const input = { ...defaultTripInput(), endDate: dateAfter(defaultTripInput().startDate, 13) };
    const controller = new AbortController();
    fetchMock.mockImplementation(async (_url, options) => {
      const prompt = JSON.parse(JSON.parse(options!.body as string).messages[1].content);
      return response(outputForDates(prompt.dates));
    });
    await expect(
      generateTrip(input, {
        signal: controller.signal,
        onProgress(stage) {
          if (stage === "planning_days" && fetchMock.mock.calls.length === 1) controller.abort();
        },
      }),
    ).rejects.toHaveProperty("name", "AbortError");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(consumePlanningQuota).toHaveBeenCalledOnce();
  });
  it("does not expose unexpected reasoning fields from a provider in previews, trips, or logs", async () => {
    fetchMock.mockImplementation(async (_url, options) => {
      const body = JSON.parse(options!.body as string);
      expect(body.reasoning).toEqual({ exclude: true, enabled: false });
      return new Response(
        'data: {"model":"test/mandatory-reasoning:free","choices":[{"delta":{"reasoning":"private internal reasoning","reasoning_details":[{"text":"private internal reasoning"}]}}]}\n\n' +
          `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(validOutput()) } }] })}\n\n` +
          'data: {"choices":[],"usage":{"completion_tokens_details":{"reasoning_tokens":256}}}\n\ndata: [DONE]\n\n',
      );
    });
    const previews: unknown[] = [];
    const trip = await generateTrip(defaultTripInput(), {
      onPreview: (days) => previews.push(days),
    });
    expect(trip.days).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledOnce();
    const body = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(body.model).toBe("test/fast:free");
    expect(body.reasoning).toEqual({ exclude: true, enabled: false });
    expect(body.max_tokens).toBeLessThanOrEqual(8192);
    expect(body.provider).toMatchObject({
      data_collection: "allow",
      zdr: false,
      max_price: { prompt: 0, completion: 0 },
    });
    expect(
      JSON.stringify({ trip, previews, logs: vi.mocked(console.info).mock.calls }),
    ).not.toContain("private internal reasoning");
    expect(vi.mocked(console.info).mock.calls.map(([value]) => JSON.parse(value))).toContainEqual(
      expect.objectContaining({
        event: "llm_request_completed",
        outcome: "success",
        reasoningTokens: 256,
      }),
    );
  });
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
  it("uses automatic free selection and reports account privacy rejections while retaining the configured collection policy", async () => {
    vi.stubEnv("LLM_MAX_429_RETRIES", "2");
    fetchMock.mockResolvedValue(
      Response.json(
        {
          error: {
            code: 404,
            message: "No endpoints found matching your data policy (Zero data retention).",
          },
        },
        { status: 404 },
      ),
    );
    await expect(generateTrip(defaultTripInput())).resolves.toMatchObject({
      generationMethod: "basic",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(consumePlanningQuota).toHaveBeenCalledTimes(1);
    const input = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(input.model).toBe("test/fast:free");
    expect(input.provider).toMatchObject({
      zdr: false,
      data_collection: "allow",
      require_parameters: true,
      max_price: { prompt: 0, completion: 0 },
    });
    const logs = vi.mocked(console.info).mock.calls.map(([value]) => JSON.parse(value));
    expect(logs.some((log) => log.event === "llm_retry_scheduled")).toBe(false);
  });
  it("keeps free pricing, schema support, and configured data-collection preferences with custom fallbacks", async () => {
    vi.stubEnv("OPENROUTER_FALLBACK_MODELS", "test-provider/test-model:free");
    fetchMock.mockResolvedValue(response(validOutput()));
    const result = await generateTrip(defaultTripInput());
    expect(result.days).toHaveLength(3);
    expect(result.days[0].activities[0].costStatus).toBe("unknown");
    const input = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(input.model).toBe("test/fast:free");
    expect(input).not.toHaveProperty("models");
    expect(input.provider).toMatchObject({
      require_parameters: true,
      allow_fallbacks: true,
      data_collection: "allow",
      zdr: false,
      max_price: { prompt: 0, completion: 0 },
      sort: "latency",
    });
    expect(input.reasoning).toEqual({ exclude: true, enabled: false });
    expect(input.max_tokens).toBeGreaterThanOrEqual(2048);
    expect(input.max_tokens).toBeLessThanOrEqual(8192);
    const prompt = JSON.parse(input.messages[1].content);
    expect(prompt.candidates[0].id).toBe("p1");
    expect(prompt.candidates[0]).not.toHaveProperty("address");
    expect(result.days[0].activities[0].placeId).toBe(demoCandidates("Lisbon")!.candidates[0].id);
    expect(input.response_format.type).toBe("json_schema");
    expect(consumePlanningQuota).toHaveBeenCalledWith();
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
    fetchMock.mockResolvedValue(response(revisionOutput([trip.days[0].date])));
    await reviseTrip(trip, [trip.days[0].id], "More museums please");
    const prompt = JSON.parse(
      JSON.parse(fetchMock.mock.calls[0][1]!.body as string).messages[1].content,
    );
    expect(prompt.currentItinerary.days).toHaveLength(1);
    expect(prompt.currentItinerary.days[0].date).toBe(trip.days[0].date);
  });
  it.each([
    "Reduce walking",
    "Find cheaper options",
    "Add coffee break",
    "Move my first stop later",
  ])("sends %s to the revision model and handles its decision", async (feedback) => {
    vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", "");
    const trip = makeDemoTrip(defaultTripInput())!;
    fetchMock.mockResolvedValue(
      response({
        days: [],
        limitations: [],
        kind: "clarification",
        message: "Which booking must stay at its original time?",
      }),
    );
    const result = await reviseTrip(trip, [trip.days[0].id], feedback);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("/chat/completions");
    const prompt = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    expect(prompt.feedback).toBe(feedback);
    expect(prompt.dates).toEqual([trip.days[0].date]);
    if (feedback === "Find cheaper options") expect(result.kind).toBe("no_change");
    else if (feedback === "Add coffee break") expect(result.kind).toBe("proposal");
    else
      expect(result).toEqual({
        kind: "clarification",
        message: "Which booking must stay at its original time?",
      });
  });
  it("repairs malformed output once and never enters an unbounded loop", async () => {
    fetchMock
      .mockResolvedValueOnce(response("not-json"))
      .mockResolvedValueOnce(response(validOutput()));
    await expect(generateTrip(defaultTripInput())).resolves.toHaveProperty("schemaVersion", 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => response("not-json"));
    await expect(generateTrip(defaultTripInput())).resolves.toMatchObject({
      generationMethod: "basic",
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
  it("rejects a valid edit that fails the requested museum increase", async () => {
    const trip = makeDemoTrip(defaultTripInput())!;
    fetchMock.mockResolvedValue(response(revisionOutput([trip.days[0].date], "p1")));
    const result = await reviseTrip(trip, [trip.days[0].id], "Add a museum");
    expect(result).toMatchObject({
      kind: "no_change",
      message: expect.stringContaining("did not add a museum"),
    });
  });
  it.each([false, true])(
    "rejects a model edit to a protected stop (persistent lock: %s)",
    async (persistent) => {
      const trip = makeDemoTrip(defaultTripInput())!;
      const day = trip.days[0];
      if (persistent) day.activities[1].keepPlaceAndTime = true;
      fetchMock.mockImplementation(async (_url, options) => {
        const prompt = JSON.parse(JSON.parse(options!.body as string).messages[1].content);
        expect(prompt.currentItinerary.days[0].activities[1]).toMatchObject({
          target: "s2",
          locked: true,
        });
        const output = revisionOutput([day.date]);
        return response({
          ...output,
          days: output.days.map((d) => ({
            ...d,
            activities: d.activities.map((a) => ({ ...a, target: "s2" })),
          })),
        });
      });
      const result = await reviseTrip(
        trip,
        [day.id],
        persistent
          ? "Add a museum"
          : "Add a museum, but keep " +
              day.activities[1].name +
              " at " +
              day.activities[1].startTime,
      );
      expect(result).toMatchObject({
        kind: "no_change",
        message: expect.stringContaining(
          persistent ? "Unlock it in the activity menu" : "protected stop",
        ),
      });
    },
  );
  it("rejects paid model configuration and preserves explicit quota errors", async () => {
    vi.stubEnv("OPENROUTER_MODEL", "paid/model");
    await expect(generateTrip(defaultTripInput())).resolves.toMatchObject({
      generationMethod: "basic",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.stubEnv("OPENROUTER_MODEL", "openrouter/free");
    fetchMock.mockResolvedValue(new Response("{}", { status: 429 }));
    await expect(reviseStrict(defaultTripInput())).rejects.toMatchObject({
      code: "PROVIDER_LIMIT",
      status: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("allows deployments to require ZDR without changing automatic free selection", async () => {
    vi.stubEnv("OPENROUTER_REQUIRE_ZDR", "true");
    fetchMock.mockResolvedValue(response(validOutput()));
    await generateTrip(defaultTripInput());
    const input = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(input.model).toBe("test/fast:free");
    expect(input.provider).toMatchObject({ zdr: true, data_collection: "allow" });
  });
  it("rejects an invalid ZDR value before reserving model quota or sending a request", async () => {
    vi.stubEnv("OPENROUTER_REQUIRE_ZDR", "invalid");
    await expect(generateTrip(defaultTripInput())).resolves.toMatchObject({
      generationMethod: "basic",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(consumePlanningQuota).not.toHaveBeenCalled();
  });
  it("retries a pre-content 429 with the same fallback list, counts quota, and reports the selected model", async () => {
    vi.stubEnv("OPENROUTER_FALLBACK_MODELS", "test-provider/test-model:free");
    vi.useFakeTimers();
    vi.stubEnv("LLM_MAX_429_RETRIES", "2");
    vi.spyOn(Math, "random").mockReturnValue(0);
    fetchMock
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 429 } },
          {
            status: 429,
            headers: { "Retry-After": new Date(Date.now() + 3000).toUTCString() },
          },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: JSON.stringify(validOutput()) } }],
          model: "test-provider/test-model:free",
        }),
      );
    const previews = vi.fn();
    const result = generateTrip(defaultTripInput(), { onPreview: previews });
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toHaveProperty("schemaVersion", 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(consumePlanningQuota).toHaveBeenCalledTimes(2);
    expect(previews).toHaveBeenCalledWith([]);
    const requests = fetchMock.mock.calls.map(([, options]) => JSON.parse(options!.body as string));
    expect(requests[0].model).toBe("test/fast:free");
    expect(requests[1].model).toBe("test-provider/test-model:free");
    const logs = vi.mocked(console.info).mock.calls.map(([value]) => JSON.parse(value));
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "llm_retry_scheduled", retry: 1, delayMs: 3000 }),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "llm_request_completed",
        attempt: 2,
        outcome: "success",
        model: "test-provider/test-model:free",
      }),
    );
  });
  it("shares two retries across the original response and its one schema repair", async () => {
    vi.useFakeTimers();
    vi.stubEnv("LLM_MAX_429_RETRIES", "2");
    vi.spyOn(Math, "random").mockReturnValue(0);
    const limitResponse = () => Response.json({ error: { code: 429 } }, { status: 429 });
    fetchMock
      .mockResolvedValueOnce(limitResponse())
      .mockResolvedValueOnce(response("not-json"))
      .mockImplementation(async () => limitResponse());
    const result = expect(reviseStrict(defaultTripInput())).rejects.toHaveProperty(
      "code",
      "PROVIDER_LIMIT",
    );
    await vi.advanceTimersByTimeAsync(3000);
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(consumePlanningQuota).toHaveBeenCalledTimes(4);
    const requests = fetchMock.mock.calls.map(([, options]) => JSON.parse(options!.body as string));
    expect(requests[1].messages).toHaveLength(2);
    expect(requests[2].messages).toHaveLength(3);
    expect(requests[3].messages).toHaveLength(3);
  });
  it("does not reset the total model deadline after retrying", async () => {
    vi.useFakeTimers();
    vi.stubEnv("LLM_MAX_429_RETRIES", "2");
    vi.stubEnv("LLM_TOTAL_TIMEOUT_MS", "11000");
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Total deadline", "TimeoutError")), ms);
      return controller.signal;
    });
    const cancel = vi.fn();
    fetchMock
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 429 } },
          {
            status: 429,
            headers: { "Retry-After": "0" },
          },
        ),
      )
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
    let complete = false;
    const result = expect(
      reviseStrict(defaultTripInput()).finally(() => {
        complete = true;
      }),
    ).rejects.toHaveProperty("code", "PROVIDER_TIMEOUT");
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9999);
    expect(complete).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("cancels pending retries with the generation request", async () => {
    vi.useFakeTimers();
    vi.stubEnv("LLM_MAX_429_RETRIES", "2");
    vi.spyOn(Math, "random").mockReturnValue(0);
    fetchMock.mockImplementation(async () =>
      Response.json({ error: { code: 429 } }, { status: 429 }),
    );
    const controller = new AbortController();
    const result = expect(
      generateTrip(defaultTripInput(), { signal: controller.signal }),
    ).rejects.toHaveProperty("name", "AbortError");
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await result;
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(consumePlanningQuota).toHaveBeenCalledTimes(1);
  });
  it("stops at the application quota before sending a retry", async () => {
    vi.useFakeTimers();
    vi.stubEnv("LLM_MAX_429_RETRIES", "2");
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.mocked(consumePlanningQuota)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        new AppError(429, "DAILY_LIMIT", "The daily allowance has been reached."),
      );
    fetchMock.mockImplementation(async () =>
      Response.json({ error: { code: 429 } }, { status: 429 }),
    );
    const result = expect(reviseStrict(defaultTripInput())).rejects.toHaveProperty(
      "code",
      "DAILY_LIMIT",
    );
    await vi.advanceTimersByTimeAsync(5000);
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(consumePlanningQuota).toHaveBeenCalledTimes(2);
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
