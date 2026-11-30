import { describe, expect, it } from "vitest";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import { undoRevision } from "@/lib/domain/undo-revision";

function fixture() {
  const trip = makeDemoTrip(defaultTripInput())!;
  const before = trip.days[0];
  const [a, b, c, d] = before.activities;
  const applied = {
    ...before,
    title: "Adjusted",
    activities: [{ ...d, startTime: "08:00" }, c, { ...a, id: "new", name: "New stop" }, b],
  };
  const current = { ...trip, days: [applied, ...trip.days.slice(1)] };
  const record = { tripId: trip.id, days: [{ before, applied, confirmed: applied }] };
  return { trip, current, record };
}
describe("single revision undo", () => {
  it("reverses a replacement, order, time and day title together", () => {
    const { trip, current, record } = fixture();
    expect(undoRevision(current, record)).toEqual({ trip, conflicts: [] });
    expect(() => undoRevision({ ...current, id: "other" }, record)).toThrow("another trip");
  });
  it("preserves conflicting time and title and a later description edit", () => {
    const { trip, current, record } = fixture();
    const edited = structuredClone(current);
    edited.days[0].title = "My day";
    edited.days[0].activities[0].startTime = "08:25";
    edited.days[0].activities[0].description = "My note";
    const result = undoRevision(edited, record);
    const expected = structuredClone(trip);
    expected.days[0].title = "My day";
    Object.assign(expected.days[0].activities[3], { startTime: "08:25", description: "My note" });
    expect(result.trip).toEqual(expected);
    expect(result.conflicts).toHaveLength(2);
  });
});
