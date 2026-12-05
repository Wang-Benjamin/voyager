import { AppError } from "@/lib/server/errors";
import * as geo from "@/lib/server/geoapify";
import * as http from "@/lib/server/http";
import * as models from "@/lib/server/planning-models";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { defaultTripInput, makeDemoTrip, demoCandidates } from "@/lib/domain/demo";
import { checkAppointments, mergeProposal } from "@/lib/domain/itinerary";
import * as google from "@/lib/server/google";
import * as places from "@/lib/server/places";
import { reviseTrip } from "@/lib/server/planner";
import { refinementContext } from "@/lib/domain/schema";
import { undoRevision } from "@/lib/domain/undo-revision";

vi.mock("@/lib/server/quotas", () => ({ consumeQuota: vi.fn(), consumePlanningQuota: vi.fn() }));

function change(target: string | null, startTime: string, candidateId = "existing", duration = 45) {
  return {
    target,
    startTime,
    candidateId,
    duration,
    description: "",
    cost: null,
    costBasis: "person",
  };
}
type MockEdit = ReturnType<typeof change>;
let responses: MockEdit[][][];
let modelDecision: { kind: "clarification" | "no_change"; message: string } | undefined;
let requestsFurtherWalking = false;
function suggest(...days: MockEdit[][]) {
  responses.push(days);
}
beforeEach(() => {
  responses = [];
  modelDecision = undefined;
  requestsFurtherWalking = false;
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.spyOn(models, "planningModels").mockResolvedValue([
    {
      id: "test/model:free",
      maxTokens: 8192,
      reasoning: { enabled: false, exclude: true },
      temperature: 0.3,
    },
  ]);
  vi.spyOn(places, "retrievePlaces").mockResolvedValue({
    ...demoCandidates("Lisbon")!,
    center: { lat: 0, lng: 0 },
  });
  vi.spyOn(places, "nearbyCafes").mockResolvedValue([]);
  const real = http.providerJson;
  vi.spyOn(http, "providerJson").mockImplementation(async (...args: Parameters<typeof real>) => {
    if (!args[0].includes("/chat/completions")) return real(...args);
    const payload = JSON.parse(String(args[1]?.body));
    const { dates } = JSON.parse(payload.messages[1].content) as { dates: string[] };
    const edits = responses.shift() ?? [];
    return {
      choices: [
        {
          message: {
            content: JSON.stringify({
              kind: "proposal",
              message: null,
              ...modelDecision,
              limitations: [],
              days: modelDecision
                ? []
                : dates.map((date, i) => ({
                    date,
                    title: "Day",
                    conditions: {
                      fixedStops: [],
                      firstStart: null,
                      walkingSubject: null,
                      lessWalking: requestsFurtherWalking,
                    },
                    activities: edits[i] ?? [],
                  })),
            }),
          },
        },
      ],
    };
  });
});
function fixture(input = defaultTripInput()) {
  const trip = makeDemoTrip(input)!;
  trip.input.destination = "Chicago";
  trip.input.currency = "USD";
  const day = trip.days[0];
  day.activities = day.activities.map((a, i) => ({
    ...a,
    name: ["Gallery", "The Dearborn", "Park", "Museum"][i],
    startTime: ["09:00", "12:30", "15:00", "17:00"][i],
    category: i === 1 ? "food" : "sightseeing",
    duration: 45,
    description: "Private custom note " + i,
    location: { lat: 41.88, lng: -87.63 + [0.03, 0.01, 0.02, 0.04][i] },
  }));
  return trip;
}
const walking = "Less walking on Day 1, but keep lunch at The Dearborn at 12:30";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
describe("review and apply scoped changes", () => {
  it.each(["less", "change it", "make it better", "this day could use some tweaks"])(
    "passes ambiguous wording to the model: %s",
    async (feedback) => {
      const trip = fixture(),
        day = trip.days[0];
      modelDecision = {
        kind: "clarification",
        message: "Would you prefer less walking, lower costs, or fewer activities?",
      };
      const route = vi.spyOn(google, "googleRoute");
      expect(await reviseTrip(trip, [day.id], feedback)).toEqual(modelDecision);
      expect(route).not.toHaveBeenCalled();
      expect(http.providerJson).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["less", "a little less please"])(
    "stops an ungrounded walking proposal before route validation: %s",
    async (feedback) => {
      const trip = fixture();
      requestsFurtherWalking = true;
      const route = vi.spyOn(google, "googleRoute");
      const result = await reviseTrip(trip, [trip.days[0].id], feedback);
      expect(result).toMatchObject({
        kind: "clarification",
        message: expect.stringContaining("spending"),
      });
      expect(route).not.toHaveBeenCalled();
    },
  );
  it("recovers an unchanged walking suggestion, then handles a fresh cost request independently", async () => {
    const trip = fixture(),
      day = trip.days[0];
    trip.input.startDate = "2026-12-05";
    trip.input.endDate = "2026-12-07";
    trip.days.forEach((d, i) => {
      d.date = ["2026-12-05", "2026-12-06", "2026-12-07"][i];
    });
    day.activities[1].keepPlaceAndTime = true;
    trip.input.currency = "EUR";
    day.activities.forEach((a) => {
      a.cost = null;
      a.costRange = null;
    });
    day.activities[0].cost = 1000;
    const p = {
      ...demoCandidates("Lisbon")!.candidates[0],
      id: "local-gallery",
      category: day.activities[0].category,
      name: "Community Gallery",
      costRange: { min: 300, max: 300, currency: "EUR" },
    };
    vi.mocked(places.retrievePlaces).mockResolvedValue({
      candidates: [p],
      timezone: "America/Chicago",
      center: { lat: 41, lng: -87 },
    });
    const route = vi.spyOn(google, "googleRoute").mockImplementation(async (stops) => ({
      status: "live",
      path: [],
      legs: stops.slice(1).map((s, i) => ({
        fromId: stops[i].id,
        toId: s.id,
        minutes: 2,
        meters: stops.every((a, j) => a.id === day.activities[j].id) ? 300 : 100,
      })),
    }));
    suggest([]);
    const walk = await reviseTrip(trip, [day.id], "Reduce walking");
    if (walk.kind !== "proposal") throw Error(walk.message);
    expect(walk.review?.[day.id].walking).toMatchObject({ beforeMeters: 900, afterMeters: 300 });
    expect(walk.proposal.days[0].activities[1]).toEqual(day.activities[1]);
    expect(walk.proposal.days.slice(1)).toEqual(trip.days.slice(1));
    route.mockClear();
    modelDecision = { kind: "clarification", message: "Should I prioritize walking or spending?" };
    const cost = await reviseTrip(trip, [day.id], "Find cheaper options");
    if (cost.kind !== "proposal") throw Error(cost.message);
    expect(cost.proposal.days[0].activities[0].name).toBe(p.name);
    expect(cost.review?.[day.id].budget?.after.unknown).toBeGreaterThan(0);
    expect(route).not.toHaveBeenCalled();
    const messages = JSON.parse(
      String(vi.mocked(http.providerJson).mock.lastCall?.[1]?.body),
    ).messages;
    expect(JSON.parse(messages[1].content)).not.toHaveProperty("previousRequests");
  });
  it.each([true, false])(
    "repairs overlapping coffee only when a travel-aware gap exists: %s",
    async (open) => {
      const trip = fixture(),
        day = trip.days[0];
      day.activities = day.activities.slice(0, 2);
      day.activities[0].name = "Chicago Cultural Center";
      day.activities[0].keepPlaceAndTime = true;
      day.activities[1].startTime = open ? "11:30" : "10:00";
      const original = structuredClone(day);
      suggest([change(null, "09:10", "coffeeBreak", 20)]);
      const result = await reviseTrip(trip, [day.id], "Add coffee break");
      expect(day).toEqual(original);
      if (open) {
        if (result.kind !== "proposal") throw Error(result.message);
        expect(result.proposal.days[0].activities[1]).toMatchObject({
          name: "Coffee break",
          startTime: "09:45",
        });
      } else
        expect(result).toMatchObject({
          kind: "no_change",
          message: expect.stringContaining("no gap"),
        });
    },
  );
  it("reserves measured travel time before offering coffee windows to the model", async () => {
    vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", "fixture");
    const trip = fixture(),
      day = trip.days[0];
    vi.spyOn(google, "googleRoute").mockResolvedValue({
      status: "live",
      path: [],
      legs: day.activities.slice(1).map((a, i) => ({
        fromId: day.activities[i].id,
        toId: a.id,
        minutes: i === 0 ? 165 : 20,
        meters: 1000,
      })),
    });
    suggest([change(null, "09:45", "coffeeBreak", 20)]);
    const result = await reviseTrip(trip, [day.id], "Add coffee break");
    if (result.kind !== "proposal") throw Error(result.message);
    expect(
      result.proposal.days[0].activities.find((a) => a.name === "Coffee break")?.startTime,
    ).toBe("13:15");
    const messages = JSON.parse(
      String(vi.mocked(http.providerJson).mock.lastCall?.[1]?.body),
    ).messages;
    expect(JSON.parse(messages[1].content).coffeeSlots[day.date][0].start).toBe("13:15");
  });
  it("includes multiple prior goals when a refinement needs clarification", async () => {
    const trip = fixture(),
      day = trip.days[0],
      history = ["Reduce cost and walk less"];
    modelDecision = {
      kind: "clarification",
      message: "Would you like to reduce walking or spending further?",
    };
    expect(
      await reviseTrip(trip, [day.id], "less", {
        refinement: { days: [day], conditions: {}, history },
      }),
    ).toEqual(modelDecision);
    const options = vi.mocked(http.providerJson).mock.calls[0][1];
    expect(JSON.parse(JSON.parse(String(options?.body)).messages[1].content)).toMatchObject({
      feedback: "less",
      previousRequests: history,
    });
  });
  it("rejects an unsupported walking interpretation of a multi-goal refinement", async () => {
    const trip = fixture(),
      day = trip.days[0];
    const route = vi.spyOn(google, "googleRoute");
    requestsFurtherWalking = true;
    const result = await reviseTrip(trip, [day.id], "even less", {
      refinement: {
        days: [day],
        history: ["Less walking and reduce cost"],
        conditions: {
          [day.id]: {
            walking: true,
            firstStart: false,
            fixed: [],
            keepPlaces: false,
            keptPlaces: [],
            replacements: [],
            goalClauses: ["reduce cost"],
          },
        },
      },
    });
    expect(result.kind).toBe("clarification");
    expect(route).not.toHaveBeenCalled();
  });
  it("checks price evidence before explaining a clear but infeasible cost request", async () => {
    const trip = fixture(),
      day = trip.days[0];
    modelDecision = {
      kind: "no_change",
      message: "There are no comparable prices for alternatives to s1.",
    };
    expect(await reviseTrip(trip, [day.id], "Find cheaper options")).toEqual({
      kind: "no_change",
      message: expect.stringContaining("comparable prices"),
    });
  });
  it("accepts a spacing goal stated without a predefined phrase", async () => {
    const trip = fixture(),
      day = trip.days[0];
    suggest([change("s4", "17:30")]);
    expect(
      (await reviseTrip(trip, [day.id], "give us more breathing room between stops")).kind,
    ).toBe("proposal");
  });
  it("resolves even less from the walking proposal and verifies further improvement", async () => {
    const trip = fixture(),
      day = trip.days[0];
    vi.spyOn(google, "googleRoute").mockImplementation(async (stops) => ({
      status: "live",
      path: [],
      legs: stops.slice(1).map((s, i) => ({
        fromId: stops[i].id,
        toId: s.id,
        minutes: 1,
        meters:
          stops[0].id === day.activities[0].id
            ? 300
            : stops[0].id === day.activities[2].id
              ? 200
              : 100,
      })),
    }));
    suggest([change("s3", "09:00"), change("s1", "15:00")]);
    const first = await reviseTrip(trip, [day.id], "less walking");
    if (first.kind !== "proposal") throw Error(first.message);
    const refinement = refinementContext(first, ["less walking"]);
    requestsFurtherWalking = true;
    suggest([]);
    expect(await reviseTrip(trip, [day.id], "even less", { refinement })).toMatchObject({
      kind: "no_change",
      message: expect.stringContaining("further"),
    });
    suggest([change("s4", "09:00"), change("s1", "17:00")]);
    const result = await reviseTrip(trip, [day.id], "even less", { refinement });
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.review?.[day.id].walking).toMatchObject({ beforeMeters: 900, afterMeters: 300 });
    expect(first.review?.[day.id].walking?.afterMeters).toBe(600);
  });
  it("refines a Chicago replacement twice and reverses the complete applied round", async () => {
    const trip = fixture(),
      day = trip.days[0];
    const [gallery, lunch, park, museum] = day.activities;
    park.name = "Maggie Daley Park";
    park.category = "nature";
    lunch.keepPlaceAndTime = true;
    const original = structuredClone(trip);
    const place = {
      ...demoCandidates("Lisbon")!.candidates[0],
      id: "alternate-park",
      category: "nature" as const,
      name: "Alternative park",
    };
    vi.spyOn(places, "retrievePlaces").mockResolvedValue({
      candidates: [place],
      timezone: "America/Chicago",
      center: lunch.location!,
    });
    // Single swaps do not improve this fixture. Moving the last visit to the first movable slot does.
    vi.spyOn(google, "googleRoute").mockImplementation(async (stops) => {
      const replaced = !stops.some((a) => a.id === park.id);
      const rotated =
        stops[0].id === museum.id && stops[2].id === gallery.id && stops[3].id === park.id;
      return {
        status: "live",
        path: [],
        legs: stops.slice(1).map((s, i) => ({
          fromId: stops[i].id,
          toId: s.id,
          meters: replaced ? 700 : rotated ? 800 : 1000,
          minutes: 2,
        })),
      };
    });
    suggest([change("s3", "15:00", "p1")]);
    suggest([change("s4", "09:00"), change("s1", "15:00"), change("s3", "17:00")]);
    suggest([change("s1", "09:05")]);
    const history = ["Less walking on Day 1"];
    const first = await reviseTrip(trip, [day.id], history[0]);
    if (first.kind !== "proposal") throw Error(first.message);
    expect(first.proposal.days[0].activities.some((a) => a.id === park.id)).toBe(false);
    const keep = "Keep Maggie Daley Park";
    const second = await reviseTrip(trip, first.dayIds, keep, {
      refinement: refinementContext(first, history),
    });
    if (second.kind !== "proposal") throw Error(second.message);
    expect(second.review?.[day.id].keptPlaces).toContain(park.id);
    const third = await reviseTrip(trip, first.dayIds, "Delay the first stop by 5 minutes", {
      refinement: refinementContext(second, [...history, keep]),
    });
    if (third.kind !== "proposal") throw Error(third.message);
    expect(trip).toEqual(original);
    expect(third.review?.[day.id].walking).toMatchObject({ beforeMeters: 3000, afterMeters: 2400 });
    const finalDay = third.proposal.days[0];
    expect(finalDay.activities[0].startTime).toBe("09:05");
    expect(finalDay.activities.map((a) => a.id)).toEqual([
      museum.id,
      lunch.id,
      gallery.id,
      park.id,
    ]);
    expect(finalDay.activities[1]).toEqual(lunch);
    const applied = mergeProposal(trip, third.proposal, third.dayIds, third.baseRevision);
    expect(
      undoRevision(applied, {
        tripId: trip.id,
        days: [{ before: day, applied: finalDay, confirmed: finalDay }],
      }),
    ).toEqual({ trip: original, conflicts: [] });
  });
  it("protects a booked lunch by ID, explains conflicts, and schedules after unlocking", async () => {
    const trip = fixture(),
      [day] = trip.days,
      lunch = day.activities[1];
    lunch.keepPlaceAndTime = true;
    const ids = [day.id];
    suggest([change("s1", "09:15")]);
    const result = await reviseTrip(trip, ids, "Delay the first stop by 15 minutes");
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.proposal.days[0].activities.find((a) => a.id === lunch.id)).toEqual(lunch);
    expect(result.review?.[day.id].fixed).toContain(lunch.id);
    for (const feedback of ["Move all activities to after 2 PM", "把所有活动移到下午2点以后"]) {
      expect(await reviseTrip(trip, ids, feedback)).toMatchObject({
        kind: "clarification",
        message: expect.stringContaining("The Dearborn is locked at 12:30. Unlock"),
      });
    }
    for (const edit of ["delete", "replace", "move", "time", "place"]) {
      const next = structuredClone(trip),
        target = next.days[0].activities[1];
      if (edit === "delete") next.days[0].activities.splice(1, 1);
      if (edit === "replace") target.id = "same-name-different-id";
      if (edit === "move") next.days[1].activities.push(...next.days[0].activities.splice(1, 1));
      if (edit === "time") target.startTime = "14:01";
      if (edit === "place") target.placeId = "different-place";
      expect(checkAppointments(trip, next)).toContain("The Dearborn");
    }
    lunch.keepPlaceAndTime = false;
    suggest([change("s1", "14:01"), change("s2", "14:46"), change("s3", "15:31")]);
    const later = await reviseTrip(trip, ids, "Move all activities to after 2 PM");
    if (later.kind !== "proposal") throw Error(later.message);
    expect(later.proposal.days[0].activities.every((a) => a.startTime > "14:00")).toBe(true);
  });
  it.each([true, false])(
    "checks actual replacement prices when other stops have missing estimates (priced alternative %s)",
    async (priced) => {
      vi.stubEnv("APP_MODE", "connected");
      const trip = fixture(),
        day = trip.days[0],
        old = day.activities[0];
      for (const activity of day.activities) activity.cost = null;
      old.cost = 1200;
      const alternative = {
        ...demoCandidates("Lisbon")!.candidates[0],
        id: "alternative",
        name: "Community Gallery",
        category: old.category,
        priceLevel: priced ? ("PRICE_LEVEL_FREE" as const) : null,
      };
      vi.spyOn(places, "retrievePlaces").mockResolvedValue({
        candidates: [alternative],
        timezone: "UTC",
        center: { lat: 0, lng: 0 },
      });
      suggest([change("s1", "09:00", "p1")]);
      const result = await reviseTrip(
        trip,
        [day.id],
        priced ? "make it better, reduce cost" : "reduce cost",
      );
      if (!priced) {
        expect(result).toMatchObject({
          kind: "no_change",
          message: expect.stringContaining("comparable prices"),
        });
        return;
      }
      if (result.kind !== "proposal") throw Error(result.message);
      expect(result.review?.[day.id].verifiedGoals).toContain(
        "Community Gallery has a lower estimated price than Gallery.",
      );
      expect(result.review?.[day.id].budget?.after.unknown).toBe(3);
      expect(result.proposal.days[0].activities[0]).toMatchObject({
        name: alternative.name,
        startTime: old.startTime,
        duration: old.duration,
        cost: 0,
      });
      expect(result.proposal.days[0].activities.slice(1)).toEqual(day.activities.slice(1));
      expect(result.proposal.days.slice(1)).toEqual(trip.days.slice(1));
    },
  );
  it.each(["swap", "remove", "free", "locked", "equal", "unknown"] as const)(
    "checks EUR cost fallback %s before apply and undo",
    async (scenario) => {
      vi.stubEnv("APP_MODE", "connected");
      const trip = fixture(),
        day = trip.days[0],
        old = day.activities[0];
      day.date = "2026-12-06";
      trip.days = [day];
      trip.input.startDate = trip.input.endDate = day.date;
      trip.input.currency = "EUR";
      trip.input.travelers = 2;
      for (const a of day.activities) {
        a.cost = null;
        a.keepPlaceAndTime = a !== old || scenario === "locked";
      }
      old.cost = scenario === "free" ? null : 2000;
      old.costBasis = "group";
      if (scenario === "remove") old.description = "Optional, unpaid.";
      const p = {
        ...demoCandidates("Lisbon")!.candidates[0],
        id: "alternative",
        name: "Riverside gallery",
        hours: scenario === "swap" ? [{ weekday: 0, opens: "09:15", closes: "12:00" }] : null,
        category: old.category,
        costRange:
          scenario === "unknown"
            ? null
            : {
                currency: "EUR",
                min: scenario === "free" ? 0 : scenario === "swap" ? 500 : 1000,
                max: scenario === "free" ? 0 : scenario === "swap" ? 500 : 1000,
              },
      };
      vi.spyOn(places, "retrievePlaces").mockResolvedValue({
        candidates: [p],
        timezone: "UTC",
        center: { lat: 0, lng: 0 },
      });
      suggest([
        change(
          "s1",
          scenario === "swap" ? "09:15" : "09:00",
          scenario === "remove" ? "remove" : "p1",
        ),
      ]);
      const baseline = structuredClone(trip);
      const result = await reviseTrip(trip, [day.id], "Find cheaper options");
      expect(trip).toEqual(baseline);
      if (scenario === "locked" || scenario === "equal" || scenario === "unknown") {
        expect(result).toMatchObject({
          kind: "no_change",
          message: expect.stringContaining(
            scenario === "locked"
              ? "locked"
              : scenario === "equal"
                ? "No cheaper alternative"
                : "comparable prices",
          ),
        });
        return;
      }
      if (result.kind !== "proposal") throw Error(result.message);
      const changed = result.proposal.days[0],
        facts = result.review?.[day.id].verifiedGoals?.join(" ");
      expect(facts).toContain(
        scenario === "free"
          ? "net savings cannot be confirmed"
          : scenario === "remove"
            ? "One fewer stop"
            : "Group estimate",
      );
      expect(changed.activities).toHaveLength(scenario === "remove" ? 3 : 4);
      if (scenario === "swap") expect(changed.activities[0].startTime).toBe("09:15");
      if (scenario !== "remove") expect(changed.activities[0].name).toBe(p.name);
      const applied = mergeProposal(trip, result.proposal, result.dayIds, result.baseRevision);
      expect(
        undoRevision(applied, {
          tripId: trip.id,
          days: [{ before: day, applied: changed, confirmed: changed }],
        }).trip,
      ).toEqual(baseline);
    },
  );
  it("keeps an unpriced selected date intact when another day has a cheaper alternative", async () => {
    vi.stubEnv("APP_MODE", "demo");
    const trip = makeDemoTrip(defaultTripInput())!;
    const [day, unpriced] = trip.days;
    for (const activity of unpriced.activities) {
      activity.cost = null;
      activity.keepPlaceAndTime = true;
    }
    suggest([change("s2", day.activities[1].startTime, "p3", day.activities[1].duration)], []);
    const result = await reviseTrip(trip, [day.id, unpriced.id], "Find cheaper options");
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.proposal.days[0]).not.toEqual(day);
    expect(result.proposal.days[1]).toEqual(unpriced);
    expect(result.summary).toContain(unpriced.date);
  });
  it.each(["omitted", "named cafe", "no gap"])(
    "repairs the actual added coffee activity: %s",
    async (scenario) => {
      const trip = fixture({
          ...defaultTripInput(),
          startDate: "2026-12-05",
          endDate: "2026-12-07",
        }),
        day = trip.days[0];
      day.activities = day.activities.slice(0, 2);
      day.activities[0].name = "Chicago Cultural Center";
      day.activities[0].keepPlaceAndTime = true;
      day.activities[1].startTime = scenario === "no gap" ? "10:00" : "12:30";
      const cafe = {
        ...demoCandidates("Lisbon")!.candidates[0],
        id: "test-cafe",
        name: "The Roastery",
        category: "food" as const,
        location: day.activities[0].location,
        hours: null,
      };
      const closed = {
        ...cafe,
        id: "closed",
        name: "Closed Roastery",
        hours: [{ weekday: 6, opens: "17:00", closes: "19:00" }],
      };
      vi.mocked(places.nearbyCafes).mockResolvedValue(
        scenario === "named cafe" ? [closed, cafe] : [],
      );
      const original = structuredClone(trip);
      suggest(scenario === "named cafe" ? [change(null, "09:10", "p1", 20)] : []);
      const result = await reviseTrip(trip, [day.id], "Add coffee break");
      expect(trip).toEqual(original);
      if (scenario === "no gap") {
        expect(result).toMatchObject({
          kind: "no_change",
          message: expect.stringContaining("no gap"),
        });
        return;
      }
      if (result.kind !== "proposal") throw Error(result.message);
      const [first, coffee, last] = result.proposal.days[0].activities;
      expect(first).toEqual(day.activities[0]);
      expect(last).toEqual(day.activities[1]);
      expect(coffee.name).toBe(scenario === "named cafe" ? cafe.name : "Coffee break");
      expect(coffee.startTime >= "09:45" && coffee.startTime < "12:30").toBe(true);
      expect(result.summary).toContain(scenario === "named cafe" ? cafe.name : "location TBD");
    },
  );
  it.each(["same currency", "secondary free"])(
    "recovers a sparse cost improvement after an empty model proposal: %s",
    async (scenario) => {
      const trip = fixture({
          ...defaultTripInput(),
          startDate: "2026-12-05",
          endDate: "2026-12-07",
        }),
        day = trip.days[0];
      trip.input.currency = "EUR";
      trip.input.travelers = 2;
      for (const a of day.activities) {
        a.cost = null;
        a.costRange = null;
      }
      const old = day.activities[0];
      if (scenario === "same currency") {
        old.costRange = { currency: "USD", min: 3000, max: 4000 };
        old.costBasis = "group";
      }
      const p = {
        ...demoCandidates("Lisbon")!.candidates[0],
        id: "gallery-alt",
        name: "Community Gallery",
        category: old.category,
        hours: null,
        priceLevel: null,
        costRange: scenario === "same currency" ? { currency: "USD", min: 500, max: 1000 } : null,
      };
      vi.mocked(places.retrievePlaces).mockResolvedValue({
        candidates: [p],
        timezone: "America/Chicago",
        center: old.location!,
      });
      const second = vi.spyOn(geo, "retrievePlaces").mockResolvedValue({
        candidates: [{ ...p, id: "osm-free", priceLevel: "PRICE_LEVEL_FREE" }],
        timezone: "America/Chicago",
        center: old.location!,
      });
      vi.stubEnv("GEOAPIFY_API_KEY", "fixture");
      const original = structuredClone(trip);
      suggest([]);
      const result = await reviseTrip(trip, [day.id], "Find cheaper options");
      if (result.kind !== "proposal") throw Error(result.message);
      const facts = result.review?.[day.id];
      expect(facts?.verifiedGoals?.join(" ")).toContain(
        scenario === "same currency" ? "USD" : "net savings cannot be confirmed",
      );
      expect(facts?.budget?.after.unknown).toBeGreaterThan(0);
      if (scenario === "same currency")
        expect(facts?.verifiedGoals?.join(" ")).toContain("Estimated saving for this stop");
      expect(second).toHaveBeenCalledTimes(scenario === "same currency" ? 0 : 1);
      expect(result.proposal.days[0].activities.slice(1)).toEqual(day.activities.slice(1));
      expect(trip).toEqual(original);
    },
  );
  it("can plan an unlocated break when place search finds too few venues", async () => {
    const trip = fixture({ ...defaultTripInput(), startDate: "2026-12-05", endDate: "2026-12-07" }),
      day = trip.days[0];
    vi.mocked(places.nearbyCafes).mockRejectedValue(
      new AppError(422, "INSUFFICIENT_PLACES", "Too few matches."),
    );
    suggest([]);
    const result = await reviseTrip(trip, [day.id], "Add coffee break");
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.summary).toContain("location TBD");
  });
  it("uses the latest applied day and adds a different cafe even when the model uses a candidate alias as the stop target", async () => {
    const trip = fixture(),
      day = trip.days[0];
    const [stop] = day.activities;
    const cafe = {
      ...demoCandidates("Lisbon")!.candidates[0],
      id: "first-cafe",
      googlePlaceId: "google-first",
      name: "First Coffee",
      category: "food" as const,
      location: stop.location,
      hours: null,
    };
    const second = {
      ...cafe,
      id: "second-cafe",
      googlePlaceId: "google-second",
      name: "Second Coffee",
      location: day.activities[2].location,
    };
    vi.mocked(places.nearbyCafes).mockResolvedValue([cafe]);
    suggest([]);
    const first = await reviseTrip(trip, [day.id], "Add coffee break");
    if (first.kind !== "proposal") throw Error(first.message);
    const applied = mergeProposal(trip, first.proposal, first.dayIds, first.baseRevision);
    const existing = applied.days[0].activities.find((a) => a.placeId === cafe.id)!;
    expect(existing.googlePlaceId).toBe(cafe.googlePlaceId);
    const samePlace = { ...cafe, id: "duplicate-alias" };
    vi.mocked(places.retrievePlaces).mockResolvedValue({
      candidates: [samePlace, second],
      timezone: "UTC",
      center: stop.location!,
    });
    vi.mocked(places.nearbyCafes).mockResolvedValue([samePlace, second]);
    suggest([change("p1", "10:15", "p1", 20)]);
    const next = await reviseTrip(applied, [day.id], "add a fancy coffee bar");
    if (next.kind !== "proposal") throw Error(next.message);
    expect(next.proposal.days[0].activities).toContainEqual(existing);
    expect(
      next.proposal.days[0].activities.some(
        (a) => a.placeId === second.id && a.googlePlaceId === second.googlePlaceId,
      ),
    ).toBe(true);
    expect(next.proposal.days[0].activities).toHaveLength(applied.days[0].activities.length + 1);
    const locked = structuredClone(applied);
    locked.days[0].activities.find((a) => a.id === existing.id)!.keepPlaceAndTime = true;
    expect(await reviseTrip(locked, [day.id], "Replace the existing coffee break")).toMatchObject({
      kind: "no_change",
      message: expect.stringContaining("protected"),
    });
    suggest([]);
    const replacement = await reviseTrip(applied, [day.id], "Replace the existing coffee break");
    if (replacement.kind !== "proposal") throw Error(replacement.message);
    expect(replacement.proposal.days[0].activities.some((a) => a.id === existing.id)).toBe(false);
    expect(replacement.proposal.days[0].activities).toHaveLength(applied.days[0].activities.length);
    vi.mocked(places.nearbyCafes).mockResolvedValue([samePlace]);
    suggest([]);
    expect(await reviseTrip(applied, [day.id], "add a fancy coffee bar")).toMatchObject({
      kind: "no_change",
      message: expect.stringContaining("No different cafe fits"),
    });
    const committed = mergeProposal(applied, next.proposal, next.dayIds, next.baseRevision);
    expect(
      undoRevision(committed, {
        tripId: trip.id,
        days: [
          { before: applied.days[0], applied: committed.days[0], confirmed: committed.days[0] },
        ],
      }).trip,
    ).toEqual(applied);
  });
  it("schedules a coffee break without moving existing stops or guessing a price", async () => {
    const trip = fixture(),
      day = trip.days[0];
    suggest([change(null, "09:45", "coffeeBreak", 20)]);
    const result = await reviseTrip(trip, [day.id], "add a coffee break");
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.proposal.days[0].activities.filter((a) => a.name !== "Coffee break")).toEqual(
      day.activities,
    );
    expect(result.proposal.days[0].activities[1]).toMatchObject({
      name: "Coffee break",
      cost: null,
      startTime: "09:45",
    });
  });
  it("marks missing day prices in the budget preview", async () => {
    vi.stubEnv("APP_MODE", "demo");
    const trip = makeDemoTrip(defaultTripInput())!;
    const day = trip.days[0];
    day.activities[0].cost = null;
    suggest([change("s2", day.activities[1].startTime, "p3", day.activities[1].duration)]);
    const result = await reviseTrip(trip, [day.id], "cheap");
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.review?.[day.id].budget?.before.unknown).toBeGreaterThan(0);
  });
  it("verifies the proposed order using the same walking metric and keeps lunch and other days intact", async () => {
    vi.stubEnv("APP_MODE", "connected");
    const trip = fixture(),
      before = structuredClone(trip);
    const lookup = vi.spyOn(places, "retrievePlaces");
    vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", "mock-routes-key");
    const route = vi.fn(async (url: string, options: RequestInit) => {
      expect(url).toContain("directions/v2:computeRoutes");
      const payload = JSON.parse(String(options.body));
      expect(payload.travelMode).toBe("WALK");
      const stops = [payload.origin, ...payload.intermediates, payload.destination].map((stop) =>
        Number(stop.location.latLng.longitude),
      );
      return Response.json({
        routes: [
          {
            polyline: { encodedPolyline: "??" },
            legs: stops.slice(1).map((lng, i) => ({
              duration: "120s",
              distanceMeters: Math.round(Math.abs(lng - stops[i]) * 100000),
            })),
          },
        ],
      });
    });
    vi.stubGlobal("fetch", route);
    suggest([change("s1", "15:00"), change("s3", "09:00")]);
    const result = await reviseTrip(
      trip,
      trip.days.map((d) => d.id),
      walking,
    );
    expect(trip).toEqual(before);
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.dayIds).toEqual([trip.days[0].id]);
    expect(result.review?.[trip.days[0].id]).toMatchObject({
      walking: { beforeMeters: 5000, afterMeters: 4000, beforeMinutes: 6, afterMinutes: 6 },
      fixed: [trip.days[0].activities[1].id],
    });
    expect(result.summary).toContain("5000 m → 4000 m");
    expect(route.mock.calls.length).toBeGreaterThan(1);
    expect(lookup).toHaveBeenCalled();
    const applied = mergeProposal(trip, result.proposal, result.dayIds, result.baseRevision);
    expect(applied.days.slice(1)).toEqual(before.days.slice(1));
    expect(applied.days[0].activities[1]).toEqual(before.days[0].activities[1]);
    for (const a of applied.days[0].activities)
      expect({ ...a, startTime: "" }).toEqual({
        ...before.days[0].activities.find((old) => old.id === a.id),
        startTime: "",
      });
  });
  it.each([
    ["Start after 11 AM", "11:01"],
    ["Delay the first stop by 30 minutes", "09:30"],
  ])(
    "checks actual first-stop time and preserves every other feasible field: %s",
    async (feedback, time) => {
      const trip = fixture(),
        before = structuredClone(trip);
      suggest([change("s1", time)]);
      const result = await reviseTrip(trip, [trip.days[0].id], feedback);
      if (result.kind !== "proposal") throw Error(result.message);
      const expected = structuredClone(before);
      expected.days[0].activities[0].startTime = time;
      expect(mergeProposal(trip, result.proposal, result.dayIds, result.baseRevision)).toEqual(
        expected,
      );
      expect(trip).toEqual(before);
    },
  );
  it("applies separate time constraints to the corresponding selected days", async () => {
    const trip = fixture();
    suggest([change("s1", "09:15")], [change("s1", "09:05")]);
    const result = await reviseTrip(
      trip,
      trip.days.map((d) => d.id),
      "Day 1: start at 09:15; Day 2: delay the first stop by 5 minutes, but leave Day 3 unchanged",
    );
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.dayIds).toEqual(trip.days.slice(0, 2).map((d) => d.id));
    expect(result.proposal.days.map((d) => d.activities[0].startTime)).toEqual([
      "09:15",
      "09:05",
      "09:00",
    ]);
  });
  it("verifies the route of the replacement proposed by the model", async () => {
    const trip = fixture(),
      day = trip.days[0];
    const place = {
      ...demoCandidates("Lisbon")!.candidates[0],
      id: "nearby",
      category: "sightseeing" as const,
      location: { lat: 41.88, lng: -87.62 },
    };
    const lookup = vi
      .spyOn(places, "retrievePlaces")
      .mockResolvedValue({ candidates: [place], timezone: "UTC", center: place.location });
    const originalIds = new Set(day.activities.map((a) => a.id));
    let originalOrders = 0;
    vi.spyOn(google, "googleRoute").mockImplementation(async (stops) => {
      const replacement = stops.some((s) => !originalIds.has(s.id));
      if (!replacement) {
        originalOrders++;
        expect(lookup).toHaveBeenCalled();
      }
      return {
        status: "live",
        path: [],
        legs: stops.slice(1).map((s, i) => ({
          fromId: stops[i].id,
          toId: s.id,
          meters: replacement ? 50 : 100,
          minutes: 1,
        })),
      };
    });
    suggest([change("s1", "09:00", "p1")]);
    const result = await reviseTrip(trip, [day.id], walking);
    if (result.kind !== "proposal") throw Error(result.message);
    expect(originalOrders).toBe(3);
    expect(result.proposal.days[0].activities.filter((a) => !originalIds.has(a.id))).toHaveLength(
      1,
    );
    expect(result.proposal.days[0].activities[1]).toEqual(day.activities[1]);
  });
  it.each(["alternative", "reorder", "no change", "repeat requested"] as const)(
    "checks other days before measuring walking routes: %s",
    async (scenario) => {
      const trip = fixture(),
        [day, other] = trip.days;
      const duplicate = {
        ...demoCandidates("Lisbon")!.candidates[0],
        id: "best",
        name: "Riverside Park",
        address: "20 River Road",
        location: { lat: 41.88, lng: -87.615 },
        category: "sightseeing" as const,
      };
      Object.assign(other.activities[0], {
        name: duplicate.name,
        address: duplicate.address,
        placeId: scenario === "alternative" ? null : duplicate.id,
        location: duplicate.location,
      });
      const different = {
        ...duplicate,
        id: "second",
        address: "120 River Road",
        location: { lat: 41.88, lng: -87.616 },
      };
      const snapshot = structuredClone(trip);
      vi.mocked(places.retrievePlaces).mockResolvedValue({
        candidates: scenario === "alternative" ? [duplicate, different] : [duplicate],
        timezone: "UTC",
        center: duplicate.location,
      });
      vi.spyOn(google, "googleRoute").mockImplementation(async (stops) => {
        const meters = stops.some((a) => a.location?.lng === duplicate.location.lng)
          ? 10
          : stops.some((a) => a.location?.lng === different.location.lng)
            ? 50
            : scenario === "reorder" && stops.some((a, i) => a.id !== day.activities[i]?.id)
              ? 70
              : 100;
        return {
          status: "live",
          path: [],
          legs: stops
            .slice(1)
            .map((a, i) => ({ fromId: stops[i].id, toId: a.id, meters, minutes: 1 })),
        };
      });
      if (scenario === "reorder")
        modelDecision = { kind: "no_change", message: "No alternatives." };
      if (scenario === "repeat requested") suggest([change("s1", "09:00", "p1")]);
      const result = await reviseTrip(
        trip,
        [day.id],
        scenario === "repeat requested"
          ? "Reduce walking, but revisit Riverside Park"
          : "Reduce walking",
      );
      const sent = JSON.parse(String(vi.mocked(http.providerJson).mock.calls[0][1]?.body));
      const payload = JSON.parse(sent.messages[1].content);
      expect(payload.candidates.map((p: { name: string }) => p.name)).toEqual(
        scenario === "alternative" || scenario === "repeat requested" ? [duplicate.name] : [],
      );
      expect(trip).toEqual(snapshot);
      if (scenario === "no change") {
        expect(result).toMatchObject({
          kind: "no_change",
          message: expect.stringContaining("does not reduce walking"),
        });
        return;
      }
      if (result.kind !== "proposal") throw Error(result.message);
      expect(result.proposal.days.slice(1)).toEqual(snapshot.days.slice(1));
      const stops = result.proposal.days[0].activities;
      if (scenario === "reorder")
        expect(stops.map((a) => a.id).sort()).toEqual(day.activities.map((a) => a.id).sort());
      else
        expect(
          stops.some(
            (a) => a.placeId === (scenario === "alternative" ? different.id : duplicate.id),
          ),
        ).toBe(true);
    },
  );
  it("tries another candidate when two selected days propose the same new place", async () => {
    const trip = fixture(),
      [first, second] = trip.days;
    const sources = demoCandidates("Lisbon")!.candidates;
    const shared = {
      ...sources[0],
      id: "shared",
      name: "Shared Gallery",
      address: "1 Example Street",
      location: { lat: 41.88, lng: -87.621 },
      category: "sightseeing" as const,
    };
    const alternative = {
      ...shared,
      id: "unique",
      name: "Other Gallery",
      address: "2 Example Street",
      location: { lat: 41.88, lng: -87.622 },
    };
    second.activities = first.activities.map((a, i) => ({ ...a, id: second.activities[i].id }));
    first.activities.slice(1).forEach((a) => (a.keepPlaceAndTime = true));
    second.activities.slice(1).forEach((a) => (a.keepPlaceAndTime = true));
    vi.mocked(places.retrievePlaces).mockResolvedValue({
      candidates: [shared, alternative],
      timezone: "UTC",
      center: shared.location,
    });
    vi.spyOn(google, "googleRoute").mockImplementation(async (stops) => ({
      status: "live",
      path: [],
      legs: stops.slice(1).map((a, i) => ({
        fromId: stops[i].id,
        toId: a.id,
        meters:
          stops[0].location?.lng === shared.location.lng
            ? 30
            : stops[0].location?.lng === alternative.location.lng
              ? 50
              : 100,
        minutes: 1,
      })),
    }));
    suggest([change("s1", "09:00", "p1")], [change("s1", "09:00", "p1")]);
    const result = await reviseTrip(trip, [first.id, second.id], "Reduce walking");
    if (result.kind !== "proposal") throw Error(result.message);
    expect(result.proposal.days.slice(0, 2).map((d) => d.activities[0].placeId)).toEqual([
      shared.id,
      alternative.id,
    ]);
  });
  it("treats a Google route with a missing leg distance as unverifiable", async () => {
    vi.stubEnv("APP_MODE", "connected");
    vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", "mock-routes-key");
    const trip = fixture();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          routes: [
            {
              polyline: { encodedPolyline: "??" },
              legs: [
                { duration: "60s", distanceMeters: 100 },
                { duration: "60s" },
                { duration: "60s", distanceMeters: 200 },
              ],
            },
          ],
        }),
      ),
    );
    expect(await reviseTrip(trip, [trip.days[0].id], walking)).toMatchObject({
      kind: "no_change",
      message: expect.stringContaining("could not be verified"),
    });
  });
  it("explains conflicting times and mismatched scope", async () => {
    const trip = fixture(),
      ids = [trip.days[0].id];
    for (const [feedback, reason] of [
      ["Start after 12 PM, but keep lunch at The Dearborn at 12:30", "first-stop time"],
      ["Start after 11 AM on Day 2", "outside"],
      ["Keep lunch at The Dearborn at 13:00", "matching"],
    ]) {
      expect(await reviseTrip(trip, ids, feedback)).toMatchObject({
        kind: reason === "first-stop time" ? "no_change" : "clarification",
        message: expect.stringContaining(reason),
      });
    }
  });
  it("never claims a reduction for an illustrative, missing or equal route", async () => {
    const trip = fixture(),
      ids = [trip.days[0].id];
    vi.spyOn(places, "retrievePlaces").mockResolvedValue({
      candidates: [],
      timezone: "UTC",
      center: { lat: 0, lng: 0 },
    });
    const route = vi.spyOn(google, "googleRoute");
    for (const status of ["unavailable", "illustrative", "live"] as const) {
      route.mockImplementation(async (stops) => ({
        status,
        path: [],
        legs: stops
          .slice(1)
          .map((s, i) => ({ fromId: stops[i].id, toId: s.id, meters: 100, minutes: 1 })),
      }));
      expect(await reviseTrip(trip, ids, walking)).toMatchObject({
        kind: "no_change",
        message: expect.stringContaining(
          status === "live" ? "does not reduce walking" : "could not be verified",
        ),
      });
    }
  });
});
