import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractOfficialAdultTicket,
  extractOfficialVenuePrice,
} from "@/lib/server/official-ticket-extraction";
import type { OfficialPriceKind } from "@/lib/domain/official-ticket-price";
import { providerJson } from "@/lib/server/http";
import { planningModels } from "@/lib/server/planning-models";
import { consumePlanningQuota } from "@/lib/server/quotas";

vi.mock("@/lib/server/http", () => ({ providerJson: vi.fn() }));
vi.mock("@/lib/server/planning-models", () => ({ planningModels: vi.fn() }));
vi.mock("@/lib/server/quotas", () => ({ consumePlanningQuota: vi.fn() }));
const url = "https://official.example/tickets";
const date = "2026-12-12";
const splitLines = ["Admission tickets", "Adult", "EUR 20.00"];
const signal = () => new AbortController().signal;
function extract(lines: string[], visitDate = date) {
  return extractOfficialAdultTicket([{ url, lines }], visitDate, {
    signal: signal(),
    requestId: "test",
  });
}
function completion(ticket: unknown) {
  return { choices: [{ message: { content: JSON.stringify({ ticket }) } }] };
}
function answer(patch: Record<string, unknown> = {}) {
  return {
    pageId: "p1",
    lineIds: ["p1l1", "p1l2", "p1l3"],
    amount: 2000,
    currency: "EUR",
    evidence: splitLines.join(" "),
    ...patch,
  };
}
beforeEach(() => {
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("OPENROUTER_API_KEY", "test-only-key");
  vi.stubEnv("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1");
  vi.stubEnv("OPENROUTER_MODEL", "openrouter/free");
  vi.stubEnv("OPENROUTER_FALLBACK_MODELS", "");
  vi.stubEnv("OPENROUTER_REQUIRE_ZDR", "false");
  vi.stubEnv("OPENROUTER_DATA_COLLECTION", "allow");
  vi.stubEnv("LLM_TOTAL_TIMEOUT_MS", "90000");
  vi.mocked(planningModels)
    .mockReset()
    .mockResolvedValue([{ id: "test/fast:free", maxTokens: 8192, temperature: 0.3 }]);
  vi.mocked(consumePlanningQuota).mockReset().mockResolvedValue(undefined);
  vi.mocked(providerJson).mockReset().mockResolvedValue(completion(null));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("deterministic official adult admission quotes", () => {
  it.each([
    ["Adult general admission: EUR 20.00", 2000, "EUR"],
    ["Adult admission: €20,50", 2050, "EUR"],
    ["Regular admission: GBP 12.50", 1250, "GBP"],
    ["Adult entry ticket: JPY 1,200", 1200, "JPY"],
    ["Adult admission: $20 USD", 2000, "USD"],
    ["General admission: USD 0", 0, "USD"],
  ])("extracts %s without using a model", async (line, amount, currency) => {
    expect(await extract([String(line)])).toEqual({
      amount,
      currency,
      evidence: line,
      sourceUrl: url,
    });
    expect(providerJson).not.toHaveBeenCalled();
    expect(consumePlanningQuota).not.toHaveBeenCalled();
  });
  it("ignores a clearly separate child ticket rather than replacing the adult amount", async () => {
    expect(await extract(["Adult admission: EUR 20", "Child admission: EUR 5"])).toMatchObject({
      amount: 2000,
    });
  });
  it("accepts an explicit visit-date price interval and rejects dates outside it", async () => {
    const lines = [
      "Adult general admission: EUR 20",
      "Admission prices valid from 2026-01-01 through 2026-12-31",
    ];
    expect(await extract(lines)).toMatchObject({ amount: 2000 });
    expect(await extract(lines, "2027-01-01")).toBeNull();
  });
  it("extracts a typed JSON-LD offer only within its supported validity period", async () => {
    const line =
      "Structured Offer: " +
      JSON.stringify({
        name: "Adult general admission",
        price: "25.00",
        currency: "USD",
        validFrom: "2026-01-01",
        validThrough: "2026-12-31",
        availability: "https://schema.org/InStock",
      });
    expect(await extract([line])).toEqual({
      amount: 2500,
      currency: "USD",
      evidence: line,
      sourceUrl: url,
    });
    expect(await extract([line], "2027-01-01")).toBeNull();
  });
  it("fails closed on contradictory explicit regular adult prices", async () => {
    expect(
      await extractOfficialAdultTicket(
        [
          { url, lines: ["Adult admission EUR 20"] },
          { url: "https://official.example/admission", lines: ["Adult regular admission EUR 25"] },
        ],
        date,
        { signal: signal() },
      ),
    ).toBeNull();
    expect(providerJson).not.toHaveBeenCalled();
  });
  it("does not ignore competing partially parsed or split adult quotes", async () => {
    expect(
      await extract(["Adult admission EUR 20", "Adult admission EUR 20 or EUR 25"]),
    ).toBeNull();
    expect(await extract(["Admission tickets", "Adult", "EUR 20", "Adult", "EUR 25"])).toBeNull();
    expect(providerJson).not.toHaveBeenCalled();
  });
  it.each([
    "Adult audio guide: CAD 8",
    "Adult parking: EUR 10",
    "Adult equipment rental: USD 12",
    "Adult admission from USD 20",
    "Adult general admission EUR 20–30",
    "Adult member admission USD 10",
    "Adult online price admission EUR 20",
    "Adult admission: $20",
    "Adult admission: ¥1200",
    "Adult admission: EUR 12.345",
    "Adult regular admission for December 2026: EUR 20",
  ])("never treats an unsupported quote as regular admission: %s", async (line) => {
    expect(await extract([line])).toBeNull();
    expect(vi.mocked(providerJson).mock.calls.length).toBeLessThanOrEqual(1);
  });
  it("does not omit a neighboring mandatory booking condition", async () => {
    expect(await extract([...splitLines, "Advance booking required"])).toBeNull();
    expect(providerJson).not.toHaveBeenCalled();
    expect(await extract(["Adult admission EUR 20 | Online booking only"])).toBeNull();
  });
  it("rejects invalid dates, HTTP sources, oversized text and unexpected structured offer fields", async () => {
    expect(await extract(["Adult admission EUR 20"], "2026-02-30")).toBeNull();
    expect(
      await extractOfficialAdultTicket(
        [{ url: "http://official.example", lines: splitLines }],
        date,
        { signal: signal() },
      ),
    ).toBeNull();
    expect(await extract(["Adult admission EUR 20", "x".repeat(1201)])).toBeNull();
    expect(
      await extract([
        "Structured Offer: " +
          JSON.stringify({
            name: "Adult admission",
            price: "20",
            currency: "EUR",
            priceSpecification: "online-only",
          }),
      ]),
    ).toBeNull();
  });
});

describe("one bounded structured extraction for adjacent ticket text", () => {
  it("validates complete line evidence and uses server-matched source URLs", async () => {
    vi.mocked(providerJson).mockResolvedValue(completion(answer()));
    expect(await extract(splitLines)).toEqual({
      amount: 2000,
      currency: "EUR",
      evidence: splitLines.join(" "),
      sourceUrl: url,
    });
    expect(providerJson).toHaveBeenCalledOnce();
    expect(consumePlanningQuota).toHaveBeenCalledOnce();
    const call = vi.mocked(providerJson).mock.calls[0];
    const body = JSON.parse(String(call[1]?.body));
    expect(body.model).toBe("test/fast:free");
    expect(body.provider.max_price).toEqual({ prompt: 0, completion: 0 });
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.tools).toBeUndefined();
    expect(JSON.stringify(body.messages)).not.toContain("official.example");
    const input = JSON.parse(body.messages[1].content);
    expect(input.pages[0]).toEqual({
      id: "p1",
      lines: splitLines.map((text, index) => ({ id: `p1l${index + 1}`, text })),
    });
    expect(call[2]).toBeLessThanOrEqual(12000);
    expect(call[4]?.requestId).toBe("test");
  });
  it.each([
    { amount: 1500 },
    { currency: "USD" },
    { evidence: "Adult admission EUR 20" },
    { lineIds: ["p1l1", "p1l3"] },
    { lineIds: ["p2l1"] },
    { lineIds: ["p1l1", "p1l2", "p1l2"] },
    { sourceUrl: "https://invented.example" },
  ])("rejects unsupported model fields or evidence %j", async (patch) => {
    vi.mocked(providerJson).mockResolvedValue(completion(answer(patch)));
    expect(await extract(splitLines)).toBeNull();
    expect(providerJson).toHaveBeenCalledOnce();
  });
  it("refuses evidence spanning a loader omission separator", async () => {
    const lines = ["Adult admission", "[Unrelated page content omitted]", "EUR 20.00"];
    vi.mocked(providerJson).mockResolvedValue(completion(answer({ evidence: lines.join(" ") })));
    expect(await extract(lines)).toBeNull();
    expect(providerJson).toHaveBeenCalledOnce();
  });
  it("does not retry a provider failure or bypass quota refusal", async () => {
    vi.mocked(providerJson).mockRejectedValue(new Error("provider unavailable"));
    expect(await extract(splitLines)).toBeNull();
    expect(providerJson).toHaveBeenCalledOnce();
    vi.mocked(providerJson).mockClear();
    vi.mocked(consumePlanningQuota).mockRejectedValue(new Error("quota reached"));
    expect(await extract(splitLines)).toBeNull();
    expect(providerJson).not.toHaveBeenCalled();
  });
  it("does not call a configured paid model and skips model extraction in Demo", async () => {
    vi.stubEnv("OPENROUTER_MODEL", "vendor/paid-model");
    expect(await extract(splitLines)).toBeNull();
    expect(providerJson).not.toHaveBeenCalled();
    vi.stubEnv("APP_MODE", "demo");
    expect(await extract(splitLines)).toBeNull();
    expect(providerJson).not.toHaveBeenCalled();
  });
  it("honors cancellation before dispatch and while selecting a free model", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("Cancelled", "AbortError"));
    await expect(
      extractOfficialAdultTicket([{ url, lines: splitLines }], date, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(providerJson).not.toHaveBeenCalled();
    const active = new AbortController();
    vi.mocked(planningModels).mockImplementation(() => new Promise(() => {}));
    const task = extractOfficialAdultTicket([{ url, lines: splitLines }], date, {
      signal: active.signal,
    });
    active.abort(new DOMException("Cancelled", "AbortError"));
    await expect(task).rejects.toMatchObject({ name: "AbortError" });
    expect(consumePlanningQuota).not.toHaveBeenCalled();
  });
  it("bounds model discovery by the configured timeout without spending quota afterward", async () => {
    vi.useFakeTimers();
    vi.stubEnv("LLM_TOTAL_TIMEOUT_MS", "10");
    vi.mocked(planningModels).mockImplementation(() => new Promise(() => {}));
    const task = extract(splitLines);
    await vi.advanceTimersByTimeAsync(10);
    expect(await task).toBeNull();
    expect(consumePlanningQuota).not.toHaveBeenCalled();
    expect(providerJson).not.toHaveBeenCalled();
  });
});

describe("category-aware official venue quotes", () => {
  const venue = (lines: string[], kind: OfficialPriceKind, visitDate = date) =>
    extractOfficialVenuePrice([{ url, lines }], visitDate, {
      kind,
      signal: signal(),
      requestId: "venue",
    });

  it("keeps the default venue API identical to legacy adult admission without adding kind", async () => {
    const pages = [{ url, lines: ["Adult admission: EUR 20"] }];
    const result = await extractOfficialVenuePrice(pages, date, { signal: signal() });
    expect(result).toEqual(await extractOfficialAdultTicket(pages, date, { signal: signal() }));
    expect(result).not.toHaveProperty("kind");
  });

  it.each([
    ["Set lunch: USD 25 per person", 2500, "USD"],
    ["Prix fixe menu: EUR 35 per guest", 3500, "EUR"],
    ["Three-course dinner: GBP 45/person", 4500, "GBP"],
    ["Fixed-price dinner menu: CAD 55 per diner", 5500, "CAD"],
    ["Lunch buffet: EUR 20 per person", 2000, "EUR"],
    ["Tasting menu: JPY 18,000 per person", 18000, "JPY"],
    ["Set meal EUR 35 per person; service charge included", 3500, "EUR"],
  ])("extracts one explicit fixed meal quote: %s", async (line, amount, currency) => {
    expect(await venue([String(line)], "set-meal")).toEqual({
      amount,
      currency,
      evidence: line,
      sourceUrl: url,
      kind: "set-meal",
    });
    expect(providerJson).not.toHaveBeenCalled();
  });

  it.each([
    "Soup: USD 12 per person",
    "À la carte menu: EUR 25 per person",
    "Set lunch: USD 25",
    "Set lunch USD 50 per table",
    "Set dinner USD 35 per person for two guests",
    "Set lunch from EUR 25 per person",
    "Set meal EUR 20–35 per person",
    "Child set meal USD 12 per person",
    "Member set meal EUR 20 per person",
  ])("refuses individual dishes, missing units and conditional meals: %s", async (line) => {
    expect(await venue([line], "set-meal")).toBeNull();
  });

  it("does not select the cheapest meal when menus or tiers have different prices", async () => {
    expect(
      await venue(["Set lunch EUR 25 per person", "Set dinner EUR 45 per person"], "set-meal"),
    ).toBeNull();
    expect(
      await venue(
        ["Set lunch EUR 25 per person", "Deluxe set lunch EUR 45 per person"],
        "set-meal",
      ),
    ).toBeNull();
    expect(providerJson).not.toHaveBeenCalled();
  });

  it.each([
    ["Standard pottery workshop: USD 60 per participant", 6000, "USD"],
    ["Basic massage service: EUR 40/person", 4000, "EUR"],
    ["Regular entry: GBP 12 per adult", 1200, "GBP"],
    ["Language lesson (standard): CHF 30 per person", 3000, "CHF"],
    ["Standard bike tour: EUR 30 per person", 3000, "EUR"],
    ["Reg. activity: EUR 20 pp", 2000, "EUR"],
  ])("extracts one explicitly standard per-person activity: %s", async (line, amount, currency) => {
    expect(await venue([String(line)], "standard-activity")).toEqual({
      amount,
      currency,
      evidence: line,
      sourceUrl: url,
      kind: "standard-activity",
    });
    expect(providerJson).not.toHaveBeenCalled();
  });

  it.each([
    "Pottery workshop USD 60 per person",
    "Standard workshop USD 60",
    "Standard class USD 90 per group",
    "Standard gift wrapping service USD 10 per person",
    "Standard retail service EUR 20 per person",
    "Standard souvenir painting USD 20 per person",
    "Premium standard workshop EUR 70 per person",
    "Standard activity upgrade EUR 20 per person",
    "Standard activity EUR 50 per person online only",
    "Standard jacket USD 50 per person",
  ])("rejects unqualified activities, products, group fees and upgrades: %s", async (line) => {
    expect(await venue([line], "standard-activity")).toBeNull();
  });

  it("keeps adjacent compulsory fees, minimum party sizes and date conditions attached", async () => {
    expect(
      await venue(
        ["Prix fixe menu EUR 35 per person", "A 12% service charge is added"],
        "set-meal",
      ),
    ).toBeNull();
    expect(await venue(["Set meal EUR 35 per person", "Minimum 2 guests"], "set-meal")).toBeNull();
    const lines = [
      "Set meal EUR 35 per person",
      "Menu prices valid from 2026-01-01 through 2026-12-31",
    ];
    expect(await venue(lines, "set-meal")).toMatchObject({ amount: 3500 });
    expect(await venue(lines, "set-meal", "2027-01-01")).toBeNull();
  });

  it.each(["set-meal", "standard-activity"] as const)(
    "reads %s structured offers without inventing a per-person unit",
    async (kind) => {
      const offer = {
        name: kind === "set-meal" ? "Prix fixe dinner menu" : "Standard pottery workshop",
        price: "45.00",
        currency: "EUR",
        description: "Per person",
        validThrough: "2026-12-31",
      };
      expect(await venue(["Structured Offer: " + JSON.stringify(offer)], kind)).toMatchObject({
        amount: 4500,
        kind,
      });
      expect(
        await venue(["Structured Offer: " + JSON.stringify({ ...offer, description: "" })], kind),
      ).toBeNull();
    },
  );

  it.each([
    ["set-meal", ["Prix fixe dinner menu", "Per person", "EUR 45"], 4500, "EUR"],
    ["standard-activity", ["Standard workshop", "Rate per participant", "USD 60"], 6000, "USD"],
  ] as const)(
    "uses the same bounded evidence-only model fallback for %s",
    async (kind, sourceLines, amount, currency) => {
      const lines = [...sourceLines];
      vi.mocked(providerJson).mockResolvedValue(
        completion(answer({ amount, currency, evidence: lines.join(" ") })),
      );
      expect(await venue(lines, kind)).toEqual({
        amount,
        currency,
        evidence: lines.join(" "),
        sourceUrl: url,
        kind,
      });
      expect(providerJson).toHaveBeenCalledOnce();
      expect(consumePlanningQuota).toHaveBeenCalledOnce();
      const body = JSON.parse(String(vi.mocked(providerJson).mock.calls[0][1]?.body));
      expect(JSON.parse(body.messages[1].content).kind).toBe(kind);
      expect(body.messages[0].content).toContain("explicit per-person rate");
      expect(JSON.stringify(body.messages)).not.toContain("official.example");
      expect(body.provider.max_price).toEqual({ prompt: 0, completion: 0 });
    },
  );

  it("does not trust a model's invented unit, amount, kind or hidden-context selection", async () => {
    const lines = ["Prix fixe menu", "Meal price", "EUR 45"];
    vi.mocked(providerJson).mockResolvedValue(
      completion(answer({ amount: 4500, evidence: lines.join(" ") })),
    );
    expect(await venue(lines, "set-meal")).toBeNull();
    const actual = ["Prix fixe menu", "Per person", "EUR 45"];
    vi.mocked(providerJson).mockResolvedValue(
      completion(answer({ amount: 4000, evidence: actual.join(" ") })),
    );
    expect(await venue(actual, "set-meal")).toBeNull();
    vi.mocked(providerJson).mockResolvedValue(
      completion(answer({ amount: 4500, evidence: actual.join(" "), kind: "set-meal" })),
    );
    expect(await venue(actual, "set-meal")).toBeNull();
    const gap = ["Prix fixe menu per person", "[Unrelated page content omitted]", "EUR 45"];
    vi.mocked(providerJson).mockResolvedValue(
      completion(answer({ amount: 4500, evidence: gap.join(" ") })),
    );
    expect(await venue(gap, "set-meal")).toBeNull();
  });
});
