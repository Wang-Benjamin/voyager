import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDemoTrip, defaultTripInput } from "@/lib/domain/demo";
import { googleReferences, needsPlaceRefresh } from "@/lib/domain/place-storage";
import { FileRepository } from "@/lib/server/repository";
import { refreshGooglePlaces } from "@/lib/server/place-refresh";
import { googlePlace } from "@/lib/server/google-places";
import { fitPlaceSchedule } from "@/lib/server/place-schedule";
vi.mock("@/lib/server/google-places", () => ({ googlePlace: vi.fn() }));
const directories: string[] = [];
afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
function googleTrip() {
  const trip = makeDemoTrip(defaultTripInput())!;
  trip.days = trip.days.map((day) => ({
    ...day,
    activities: day.activities.map((activity) => ({
      ...activity,
      name: "Original Google name",
      googlePlaceId: "canonical-id",
      sources: [
        {
          provider: "google" as const,
          id: "canonical-id",
          url: "https://www.google.com/maps",
          retrievedAt: "2026-11-22",
        },
      ],
    })),
  }));
  return trip;
}
describe("Google references and refreshed presentation", () => {
  it("does not persist Google prices and preserves user-entered fixed ticket costs", async () => {
    const trip = googleTrip();
    const [meal, ticket] = trip.days[0].activities;
    Object.assign(meal, {
      cost: null,
      costRange: { min: 2000, max: 3000, currency: "USD" },
      priceLevel: "PRICE_LEVEL_MODERATE",
      costStatus: "source",
    });
    Object.assign(ticket, { cost: 2500, costStatus: "user" });
    const stored = googleReferences(trip);
    expect(stored.days[0].activities[0]).toMatchObject({
      costRange: null,
      priceLevel: null,
      cost: null,
    });
    expect(stored.days[0].activities[1]).toMatchObject({ cost: 2500, costStatus: "user" });
    vi.mocked(googlePlace).mockResolvedValue({
      id: "canonical-id",
      googlePlaceId: "canonical-id",
      name: "Current",
      address: "Current",
      location: null,
      category: "other",
      openingHours: null,
      hours: null,
      costRange: { min: 2000, max: 3000, currency: "USD" },
      source: meal.sources[0],
    });
    const refreshed = await refreshGooglePlaces(stored);
    expect(googlePlace).toHaveBeenCalledOnce();
    expect(refreshed.days[0].activities[0]).toMatchObject({
      costRange: { min: 2000, max: 3000, currency: "USD" },
      costStatus: "source",
    });
    expect(refreshed.days[0].activities[1]).toMatchObject({ cost: 2500, costStatus: "user" });
    await refreshGooglePlaces(refreshed);
    expect(googlePlace).toHaveBeenCalledOnce();
  });
  it("saves IDs and schedules without persisting Google names, addresses, coordinates or hours", async () => {
    const trip = googleTrip();
    const directory = await mkdtemp(join(tmpdir(), "voyager-google-"));
    directories.push(directory);
    const store = new FileRepository(directory);
    await store.transaction(async (tx) => tx.set("plans", trip.id, trip));
    const stored = await store.get<typeof trip>("plans", trip.id);
    expect(stored).toEqual(googleReferences(trip));
    expect(JSON.stringify(stored)).not.toContain("Original Google name");
    expect(stored!.days[0].activities[0]).toMatchObject({
      name: "Saved Google place",
      googlePlaceId: "canonical-id",
      address: "",
      location: null,
      hours: null,
      openingHours: null,
    });
    expect(trip.days[0].activities[0].name).toBe("Original Google name");
    expect(needsPlaceRefresh(stored!)).toBe(true);
  });
  it("coalesces duplicate saved IDs and refreshes names before presentation while preserving scheduling", async () => {
    const trip = googleReferences(googleTrip());
    vi.mocked(googlePlace).mockResolvedValue({
      id: "canonical-id",
      googlePlaceId: "canonical-id",
      name: "Current Google name",
      address: "Current address",
      location: { lat: 40, lng: -74 },
      category: "other",
      openingHours: null,
      hours: null,
      source: { provider: "google", id: "canonical-id", url: null, retrievedAt: "2026-11-22" },
    });
    const result = await refreshGooglePlaces(trip);
    expect(googlePlace).toHaveBeenCalledOnce();
    expect(result.days[0].activities[0]).toMatchObject({
      name: "Current Google name",
      startTime: trip.days[0].activities[0].startTime,
      category: trip.days[0].activities[0].category,
    });
    expect(result.revision).toBe(trip.revision);
  });
  it("keeps schedules and IDs usable on refresh failure without inventing names", async () => {
    vi.mocked(googlePlace).mockRejectedValue(new Error("offline"));
    const trip = googleReferences(googleTrip());
    const result = await refreshGooglePlaces(trip);
    expect(result.days).toEqual(trip.days);
    expect(result.limitations.some((line) => line.includes("could not be refreshed"))).toBe(true);
  });
  it("checks anonymous AI slots against Google's known hours locally", () => {
    const activity = googleTrip().days[0].activities[0];
    const hours = [{ weekday: 1, opens: "17:30", closes: "22:00" }];
    const result = fitPlaceSchedule(
      [{ ...activity, startTime: "09:00", duration: 60, hours }],
      "2026-11-23",
      defaultTripInput(),
    );
    expect(result[0].startTime).toBe("17:30");
    expect(fitPlaceSchedule([{ ...activity, hours }], "2026-11-24", defaultTripInput())).toEqual(
      [],
    );
  });
});
