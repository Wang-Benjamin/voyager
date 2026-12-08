// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ActivityEditor } from "@/components/activity-editor";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import type { OfficialFreeVisit } from "@/lib/domain/official-ticket-price";

afterEach(cleanup);

function fixture(freeVisit?: OfficialFreeVisit) {
  const trip = makeDemoTrip(defaultTripInput())!;
  const activity = trip.days[0].activities[0];
  activity.officialTicket = {
    amount: freeVisit ? 0 : 1800,
    currency: trip.input.currency,
    evidence: freeVisit
      ? "The public sculpture is free to view."
      : "Adult general admission EUR 18.00",
    sourceUrl: "https://museum.example/tickets",
    checkedAt: "2026-12-07T00:00:00Z",
    visitDate: trip.days[0].date,
    ...(freeVisit && { freeVisit }),
  };
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(
    <ActivityEditor
      trip={trip}
      activity={activity}
      dayId={trip.days[0].id}
      onSave={onSave}
      onClose={vi.fn()}
      busy={false}
    />,
  );
  return { trip, activity, onSave };
}

it("retains official evidence when only the visit time and manual cost change", async () => {
  const { activity, onSave } = fixture();
  fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "11:20" } });
  fireEvent.change(screen.getByRole("spinbutton", { name: /Cost/ }), { target: { value: "25" } });
  fireEvent.click(screen.getByRole("button", { name: "Save activity" }));
  await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
  expect(onSave.mock.calls[0][0]).toMatchObject({
    officialTicket: activity.officialTicket,
    startTime: "11:20",
    costStatus: "user",
  });
});

it("clears the previous venue's official ticket when the place identity changes", async () => {
  const { onSave } = fixture();
  fireEvent.change(screen.getByLabelText("Activity name"), { target: { value: "Another museum" } });
  fireEvent.click(screen.getByRole("button", { name: "Save activity" }));
  await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
  expect(onSave.mock.calls[0][0].officialTicket).toBeUndefined();
});

it("does not retain an official quote for a different visit day", async () => {
  const { trip, onSave } = fixture();
  const select = screen
    .getByRole("combobox", { name: "Travel day" })
    .parentElement!.querySelector("select")!;
  fireEvent.change(select, { target: { value: trip.days[1].id } });
  fireEvent.click(screen.getByRole("button", { name: "Save activity" }));
  await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
  expect(onSave.mock.calls[0][1]).toBe(trip.days[1].id);
  expect(onSave.mock.calls[0][0].officialTicket).toBeUndefined();
});

it("does not carry a free public viewing price over to a newly described guided visit", async () => {
  const { onSave } = fixture("public-viewing");
  fireEvent.change(screen.getByLabelText(/Description/i), {
    target: { value: "Join a guided tour of the building." },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save activity" }));
  await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
  expect(onSave.mock.calls[0][0].officialTicket).toBeUndefined();
});
