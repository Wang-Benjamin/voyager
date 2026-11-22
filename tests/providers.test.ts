import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { defaultTripInput, makeDemoTrip, demoCandidates } from "@/lib/domain/demo";
import { tripDates } from "@/lib/domain/schema";
import { dateAfter } from "@/lib/domain/planning";
import { toMinor } from "@/lib/domain/itinerary";
import { generateTrip, reviseTrip } from "@/lib/server/planner";
import { googleDetails } from "@/lib/server/google";
import { retrievePlaces } from "@/lib/server/places";
import { consumeQuota } from "@/lib/server/quotas";
import { AppError } from "@/lib/server/errors";

vi.mock("@/lib/server/places", () => ({ retrievePlaces: vi.fn() }));
vi.mock("@/lib/server/quotas", () => ({ consumeQuota: vi.fn() }));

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
  vi.mocked(consumeQuota).mockClear();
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
describe("bounded LLM inference", () => {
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
        return response(outputForDates(prompt.dates));
      })
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
    const input = { ...defaultTripInput(), endDate: dateAfter(defaultTripInput().startDate, 13) };
    const result = expect(generateTrip(input)).rejects.toHaveProperty("code", "PROVIDER_TIMEOUT");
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
      return response(outputForDates(prompt.dates));
    });
    const input = { ...defaultTripInput(), endDate: dateAfter(defaultTripInput().startDate, 13) };
    const result = expect(generateTrip(input)).rejects.toHaveProperty("code", "PROVIDER_LIMIT");
    await vi.advanceTimersByTimeAsync(3000);
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(consumeQuota).toHaveBeenCalledTimes(5);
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
      return response(outputForDates(prompt.dates));
    });
    const result = await reviseTrip(
      trip,
      selected.map((day) => day.id),
      "More museums please",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(trip).toEqual(before);
    expect(result.kind).toBe("proposal");
    if (result.kind !== "proposal") throw new Error("Expected a complete proposal");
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
      "QUOTA_LIMIT",
      "Today's planning allowance has been used.",
    );
    vi.mocked(consumeQuota).mockResolvedValueOnce(undefined).mockRejectedValueOnce(quotaError);
    fetchMock.mockImplementation(async (_url, options) => {
      const prompt = JSON.parse(JSON.parse(options!.body as string).messages[1].content);
      return response(outputForDates(prompt.dates));
    });
    const input = { ...defaultTripInput(), endDate: dateAfter(defaultTripInput().startDate, 13) };
    await expect(generateTrip(input)).rejects.toBe(quotaError);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(consumeQuota).toHaveBeenCalledTimes(2);
  });
  it("recovers a truncated two-day response with reasoning headroom, usage telemetry and one larger retry", async () => {
    const input = { ...defaultTripInput(), endDate: dateAfter(defaultTripInput().startDate, 1) };
    const dates = tripDates(input.startDate, input.endDate);
    const output = outputForDates(dates);
    fetchMock
      .mockImplementationOnce(async (_url, options) => {
        const body = JSON.parse(options!.body as string);
        expect(body.max_tokens).toBeGreaterThanOrEqual(8192);
        const partial = JSON.stringify(outputForDates(dates.slice(0, 1))).slice(0, -2) + ",";
        return truncatedResponse(body.max_tokens, partial);
      })
      .mockResolvedValueOnce(response(output));
    const previews: unknown[] = [];
    const result = await generateTrip(input, { onPreview: (days) => previews.push(days) });
    expect(result.days.map((day) => day.date)).toEqual(dates);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(consumeQuota).toHaveBeenCalledTimes(2);
    const requests = fetchMock.mock.calls.map(([, options]) => JSON.parse(options!.body as string));
    expect(requests[1].max_tokens).toBeGreaterThan(requests[0].max_tokens);
    expect(requests[1].max_tokens).toBeLessThanOrEqual(16000);
    expect(requests[1].provider).toEqual(requests[0].provider);
    expect(requests[1].reasoning).toEqual({ exclude: true });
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
    await expect(generateTrip(defaultTripInput())).rejects.toMatchObject({
      code: "PROVIDER_RESPONSE",
      retryable: true,
      message: expect.stringContaining("preferences are kept"),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(consumeQuota).toHaveBeenCalledTimes(2);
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
        expect(prompt.dates.length).toBeLessThanOrEqual(3);
        expect(body.max_tokens).toBeLessThanOrEqual(16000);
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
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(consumeQuota).toHaveBeenCalledTimes(5);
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
        dates.slice(0, 3),
      );
      expect(prompts[1].previousStops[0].names[0]).toBe(result.days[0].activities[0].name);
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
    expect(requests[2].max_tokens).toBeGreaterThan(requests[1].max_tokens);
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
    expect(consumeQuota).toHaveBeenCalledOnce();
  });
  it("generates through a mandatory-reasoning endpoint without exposing reasoning in previews, trips, or logs", async () => {
    fetchMock.mockImplementation(async (_url, options) => {
      const body = JSON.parse(options!.body as string);
      if (body.reasoning?.enabled === false || body.reasoning?.effort === "none")
        return Response.json(
          {
            error: {
              code: 400,
              message: "Reasoning is mandatory for this endpoint and cannot be disabled.",
            },
          },
          { status: 400 },
        );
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
    expect(body.models).toEqual(["openrouter/free"]);
    expect(body.reasoning).toEqual({ exclude: true });
    expect(body.max_tokens).toBeLessThanOrEqual(16000);
    expect(body.provider).toMatchObject({
      data_collection: "deny",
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
  it("uses automatic free selection and reports account privacy rejections without weakening data collection", async () => {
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
    await expect(generateTrip(defaultTripInput())).rejects.toMatchObject({
      code: "PROVIDER_POLICY",
      status: 503,
      retryable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(consumeQuota).toHaveBeenCalledTimes(1);
    const input = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(input.models).toEqual(["openrouter/free"]);
    expect(input.provider).toMatchObject({
      zdr: false,
      data_collection: "deny",
      require_parameters: true,
      max_price: { prompt: 0, completion: 0 },
    });
    const logs = vi.mocked(console.info).mock.calls.map(([value]) => JSON.parse(value));
    expect(logs.some((log) => log.event === "llm_retry_scheduled")).toBe(false);
  });
  it("keeps free pricing, schema support, and data-collection restrictions with custom fallbacks", async () => {
    vi.stubEnv("OPENROUTER_FALLBACK_MODELS", "test-provider/test-model:free");
    fetchMock.mockResolvedValue(response(validOutput()));
    const result = await generateTrip(defaultTripInput());
    expect(result.days).toHaveLength(3);
    expect(result.days[0].activities[0].costStatus).toBe("unknown");
    const input = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(input.models).toEqual(["openrouter/free", "test-provider/test-model:free"]);
    expect(input).not.toHaveProperty("model");
    expect(input.provider).toMatchObject({
      require_parameters: true,
      allow_fallbacks: true,
      data_collection: "deny",
      zdr: false,
      max_price: { prompt: 0, completion: 0 },
      sort: "throughput",
    });
    expect(input.reasoning).toEqual({ exclude: true });
    expect(input.max_tokens).toBeGreaterThanOrEqual(8192);
    expect(input.max_tokens).toBeLessThanOrEqual(16000);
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
    vi.stubEnv("OPENROUTER_MODEL", "openrouter/free");
    fetchMock.mockResolvedValue(new Response("{}", { status: 429 }));
    await expect(generateTrip(defaultTripInput())).rejects.toMatchObject({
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
    expect(input.models).toEqual(["openrouter/free"]);
    expect(input.provider).toMatchObject({ zdr: true, data_collection: "deny" });
  });
  it("rejects an invalid ZDR value before reserving model quota or sending a request", async () => {
    vi.stubEnv("OPENROUTER_REQUIRE_ZDR", "invalid");
    await expect(generateTrip(defaultTripInput())).rejects.toMatchObject({
      code: "PROVIDER_SETUP",
      status: 503,
      retryable: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(consumeQuota).not.toHaveBeenCalled();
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
    expect(consumeQuota).toHaveBeenCalledTimes(2);
    expect(previews).toHaveBeenCalledWith([]);
    const requests = fetchMock.mock.calls.map(([, options]) => JSON.parse(options!.body as string));
    expect(requests[0].models).toEqual(requests[1].models);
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
    const result = expect(generateTrip(defaultTripInput())).rejects.toHaveProperty(
      "code",
      "PROVIDER_LIMIT",
    );
    await vi.advanceTimersByTimeAsync(3000);
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(consumeQuota).toHaveBeenCalledTimes(4);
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
      generateTrip(defaultTripInput()).finally(() => {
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
    expect(consumeQuota).toHaveBeenCalledTimes(1);
  });
  it("stops at the application quota before sending a retry", async () => {
    vi.useFakeTimers();
    vi.stubEnv("LLM_MAX_429_RETRIES", "2");
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.mocked(consumeQuota)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        new AppError(429, "DAILY_LIMIT", "The daily allowance has been reached."),
      );
    fetchMock.mockImplementation(async () =>
      Response.json({ error: { code: 429 } }, { status: 429 }),
    );
    const result = expect(generateTrip(defaultTripInput())).rejects.toHaveProperty(
      "code",
      "DAILY_LIMIT",
    );
    await vi.advanceTimersByTimeAsync(5000);
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(consumeQuota).toHaveBeenCalledTimes(2);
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
