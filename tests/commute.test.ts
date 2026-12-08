import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMMUTE_HEURISTICS,
  commuteSignature,
  dayCommutes,
  estimateCommute,
  pruneTransferModes,
  setTransferMode,
  transferModeFor,
  type TransportMode,
} from "@/lib/domain/commute";
import { daySchema, itinerarySchema, transportModes, type Plan } from "@/lib/domain/schema";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import { mergeProposal, publicItinerary, toItinerary } from "@/lib/domain/itinerary";
import { googleReferences } from "@/lib/domain/place-storage";
import { FileRepository } from "@/lib/server/repository";
import { updatedPlan } from "@/lib/server/plans";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function tripFixture() {
  return makeDemoTrip(defaultTripInput())!;
}

const from = { id: "first", location: { lat: 0, lng: 0 } };
const to = { id: "second", location: { lat: 0, lng: 0.01 } };

describe("local commute estimates", () => {
  it.each([
    ["walk", 1446, 20],
    ["bicycle", 1446, 8],
    ["drive", 1557, 12],
    ["transit", 1557, 18],
  ] as const)(
    "applies the documented %s heuristic without adding the separate buffer",
    (mode, meters, minutes) => {
      expect(estimateCommute(from, to, mode)).toEqual({
        fromId: from.id,
        toId: to.id,
        mode,
        meters,
        minutes,
        source: "estimated",
        rough: mode === "transit",
        bufferMinutes: 5,
      });
    },
  );

  it.each(transportModes)("retains a known zero distance and duration for %s", (mode) => {
    expect(estimateCommute(from, { ...to, location: { ...from.location } }, mode)).toMatchObject({
      meters: 0,
      minutes: 0,
      bufferMinutes: 5,
    });
  });

  it.each([
    null,
    { lat: Number.NaN, lng: 0 },
    { lat: 0, lng: Number.POSITIVE_INFINITY },
    { lat: 91, lng: 0 },
    { lat: 0, lng: 181 },
  ])("keeps unavailable coordinates distinct from zero: %j", (location) => {
    expect(estimateCommute({ ...from, location }, to, "walk")).toMatchObject({
      meters: null,
      minutes: null,
      source: "estimated",
      bufferMinutes: 5,
    });
    expect(estimateCommute(from, { ...to, location }, "transit")).toMatchObject({
      meters: null,
      minutes: null,
      rough: true,
    });
  });

  it("clamps spherical rounding at antipodal points and remains symmetric", () => {
    const antipode = { ...to, location: { lat: 0, lng: 180 } };
    const estimate = estimateCommute(from, antipode, "walk");
    expect(estimate.meters).toBe(Math.round(Math.PI * 6371000 * 1.3));
    expect(Number.isFinite(estimate.minutes)).toBe(true);
    expect(estimateCommute(antipode, from, "walk").minutes).toBe(estimate.minutes);
  });

  it("models drive access and transit waiting while keeping buffer out of commute totals", () => {
    expect(COMMUTE_HEURISTICS.accessMinutes).toEqual({
      walk: 0,
      bicycle: 0,
      drive: 8,
      transit: 12,
    });
    expect(COMMUTE_HEURISTICS.bufferMinutes).toBe(5);
    const commute = estimateCommute(from, to, "drive");
    expect(commute.minutes).toBe(12);
    expect(commute.minutes! + commute.bufferMinutes).toBe(17);
  });
});

describe("directed per-leg travel preferences", () => {
  it("defaults old trips to their trip transport without changing the stored shape", () => {
    const trip = tripFixture();
    const parsed = itinerarySchema.parse(trip);
    expect(parsed).toEqual(trip);
    expect(parsed.days[0]).not.toHaveProperty("transferModes");
    expect(dayCommutes(parsed.days[0], "drive").every((leg) => leg.mode === "drive")).toBe(true);
  });

  it("updates one adjacent directed pair without changing visits or other modes", () => {
    const day = tripFixture().days[0];
    const [a, b, c] = day.activities;
    const first = setTransferMode(day, a.id, b.id, "walk");
    const second = setTransferMode(first, b.id, c.id, "drive");
    const updated = setTransferMode(second, a.id, b.id, "bicycle");
    expect(updated.activities).toEqual(day.activities);
    expect(updated.transferModes).toEqual([
      { fromId: a.id, toId: b.id, mode: "bicycle" },
      { fromId: b.id, toId: c.id, mode: "drive" },
    ]);
    expect(transferModeFor(updated, a.id, b.id, "transit")).toBe("bicycle");
    expect(transferModeFor(updated, b.id, a.id, "transit")).toBe("transit");
    expect(day.transferModes).toBeUndefined();
  });

  it("uses a saved day default for new edges while retaining explicit pair overrides", () => {
    const day = { ...tripFixture().days[0], transport: "drive" as const };
    const [a, b, c, d] = day.activities;
    const edited = setTransferMode(day, a.id, b.id, "bicycle");
    expect(dayCommutes(edited, "walk").map((leg) => leg.mode)).toEqual([
      "bicycle",
      "drive",
      "drive",
    ]);
    const reordered = daySchema.parse({ ...edited, activities: [a, c, b, d] });
    expect(reordered.transferModes).toEqual([]);
    expect(reordered.transport).toBe("drive");
    expect(dayCommutes(reordered, "walk").every((leg) => leg.mode === "drive")).toBe(true);
  });

  it("does not create settings for nonadjacent, missing or reversed pairs", () => {
    const day = tripFixture().days[0];
    const [a, b, c] = day.activities;
    for (const [fromId, toId] of [
      [a.id, c.id],
      [b.id, a.id],
      [a.id, a.id],
      [a.id, "removed"],
    ]) {
      expect(setTransferMode(day, fromId, toId, "transit")).toEqual(day);
    }
  });

  it("prunes stale or nonadjacent settings and deterministically keeps the last duplicate", () => {
    const day = tripFixture().days[0];
    const [a, b, c, d] = day.activities;
    const selected = {
      ...day,
      transferModes: [
        { fromId: a.id, toId: b.id, mode: "walk" as const },
        { fromId: b.id, toId: c.id, mode: "bicycle" as const },
        { fromId: a.id, toId: c.id, mode: "transit" as const },
        { fromId: c.id, toId: d.id, mode: "drive" as const },
        { fromId: a.id, toId: b.id, mode: "transit" as const },
        { fromId: b.id, toId: a.id, mode: "drive" as const },
      ],
    };
    expect(pruneTransferModes(selected).transferModes).toEqual([
      { fromId: a.id, toId: b.id, mode: "transit" },
      { fromId: b.id, toId: c.id, mode: "bicycle" },
      { fromId: c.id, toId: d.id, mode: "drive" },
    ]);
    expect(daySchema.parse({ ...selected, activities: [a, b, d, c] }).transferModes).toEqual([
      { fromId: a.id, toId: b.id, mode: "transit" },
    ]);
    expect(daySchema.parse({ ...selected, activities: [a, c, d] }).transferModes).toEqual([
      { fromId: a.id, toId: c.id, mode: "transit" },
      { fromId: c.id, toId: d.id, mode: "drive" },
    ]);
  });

  it("validates preference fields and bounds input to at most eleven pairs", () => {
    const day = tripFixture().days[0];
    const [a, b] = day.activities;
    const valid = { fromId: a.id, toId: b.id, mode: "walk" };
    for (const preference of [
      { ...valid, mode: "flight" },
      { ...valid, extra: true },
      { ...valid, fromId: "" },
    ]) {
      expect(daySchema.safeParse({ ...day, transferModes: [preference] }).success).toBe(false);
    }
    expect(daySchema.safeParse({ ...day, transferModes: Array(12).fill(valid) }).success).toBe(
      false,
    );
  });

  it("produces exactly one estimate per current edge and does not invent an edge for empty days", () => {
    const day = tripFixture().days[0];
    const [a, b] = day.activities;
    const edited = setTransferMode(day, a.id, b.id, "transit");
    const commutes = dayCommutes(edited, "walk");
    expect(commutes).toHaveLength(day.activities.length - 1);
    expect(commutes[0]).toMatchObject({ fromId: a.id, toId: b.id, mode: "transit", rough: true });
    expect(commutes.slice(1).every((leg) => leg.mode === "walk")).toBe(true);
    expect(dayCommutes({ ...day, activities: [] }, "walk")).toEqual([]);
    expect(dayCommutes({ ...day, activities: [a] }, "walk")).toEqual([]);
  });

  it("invalidates a route signature for changed coordinates, ordering or mode", () => {
    const stops = [from, to];
    const modes: TransportMode[] = ["walk"];
    const signature = commuteSignature(stops, modes);
    expect(commuteSignature([{ ...from, location: { lng: 0, lat: 0 } }, to], ["walk"])).toBe(
      signature,
    );
    expect(commuteSignature([to, from], modes)).not.toBe(signature);
    expect(commuteSignature(stops, ["drive"])).not.toBe(signature);
    expect(commuteSignature([{ ...from, location: { lat: 0, lng: 1 } }, to], modes)).not.toBe(
      signature,
    );
    expect(commuteSignature([{ ...from, location: null }, to], modes)).not.toBe(signature);
  });
});

describe("commute preference persistence", () => {
  it("retains preferences across save, Google reference projection, public sharing and duplication", async () => {
    const trip = tripFixture();
    const [a, b] = trip.days[0].activities;
    trip.days[0] = setTransferMode(trip.days[0], a.id, b.id, "transit");
    trip.days[0].transport = "bicycle";
    a.googlePlaceId = "google-reference";
    a.sources = [
      { provider: "google", id: "google-reference", url: null, retrievedAt: "2026-12-06" },
    ];
    const plan: Plan = {
      ...trip,
      revision: 1,
      ownerId: "owner",
      memberIds: ["owner"],
      members: { owner: { uid: "owner", username: "Owner", role: "owner" } },
      receipts: [],
    };
    const directory = await mkdtemp(join(tmpdir(), "voyager-commute-"));
    directories.push(directory);
    const store = new FileRepository(directory);
    const changed = updatedPlan(plan, toItinerary(plan), "owner", plan.revision, randomUUID());
    await store.transaction(async (tx) => tx.set("plans", changed.id, changed));
    const stored = (await store.get<Plan>("plans", changed.id))!;
    const expected = [{ fromId: a.id, toId: b.id, mode: "transit" }];
    expect(stored.days[0].transferModes).toEqual(expected);
    expect(stored.days[0].transport).toBe("bicycle");
    expect(googleReferences(plan).days[0].transferModes).toEqual(expected);
    expect(publicItinerary(stored).days[0].transferModes).toEqual(expected);
    expect(publicItinerary(stored).days[0].transport).toBe("bicycle");
    const duplicate = itinerarySchema.parse({
      ...toItinerary(stored),
      id: randomUUID(),
      revision: 0,
    });
    expect(duplicate.days[0].transferModes).toEqual(expected);
    expect(duplicate.days[0].transport).toBe("bicycle");
    expect(duplicate.id).not.toBe(stored.id);
  });

  it("retains unaffected preferences during revision and prunes edges removed by a proposal", () => {
    const trip = tripFixture();
    const [a, b, c, d] = trip.days[0].activities;
    trip.days[0] = setTransferMode(
      setTransferMode(trip.days[0], a.id, b.id, "transit"),
      b.id,
      c.id,
      "bicycle",
    );
    const proposal = structuredClone(trip);
    proposal.days[0].activities = [a, b, d, c];
    const merged = mergeProposal(trip, proposal, [trip.days[0].id], trip.revision);
    expect(merged.days[0].transferModes).toEqual([{ fromId: a.id, toId: b.id, mode: "transit" }]);
    expect(merged.days.slice(1)).toEqual(trip.days.slice(1));
  });
});
