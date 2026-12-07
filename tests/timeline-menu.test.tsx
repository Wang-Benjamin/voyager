// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Timeline } from "@/components/timeline";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import { dayCommutes } from "@/lib/domain/commute";

afterEach(cleanup);

function fixture() {
  const trip = makeDemoTrip(defaultTripInput())!;
  const day = trip.days[0];
  const onSelect = vi.fn();
  const onReplace = vi.fn();
  const onReorder = vi.fn();
  const props = {
    trip,
    day,
    dayIndex: 0,
    editable: true,
    busy: false,
    selectedId: null,
    commutes: dayCommutes(day, trip.input.transport),
    onTransportChange: vi.fn(),
    onReviewTravelTimes: vi.fn(),
    onSelect,
    onEdit: vi.fn(),
    onAdd: vi.fn(),
    onRemove: vi.fn(),
    onReorder,
    onReplace,
    onToggleLock: vi.fn(),
  };
  return { props, first: day.activities[0], onSelect, onReplace, onReorder };
}

describe("activity menu and detail entry points", () => {
  it("keeps drag controls and opens alternatives only through the menu action", async () => {
    const { props, first, onReplace, onSelect, onReorder } = fixture();
    render(<Timeline {...props} />);
    expect(
      (screen.getByRole("button", { name: `Drag ${first.name}` }) as HTMLButtonElement).disabled,
    ).toBe(false);
    fireEvent.keyDown(screen.getByRole("button", { name: `Options for ${first.name}` }), {
      key: "ArrowDown",
    });
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "Move up" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Move down" })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "Edit or move" })).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Find an alternative" }));
    expect(onReplace).toHaveBeenCalledWith(first);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onReorder).not.toHaveBeenCalled();
  });

  it("sends activity-name clicks to details without opening the alternative picker", () => {
    const { props, first, onSelect, onReplace } = fixture();
    render(<Timeline {...props} />);
    fireEvent.click(screen.getByRole("button", { name: first.name }));
    expect(onSelect).toHaveBeenCalledWith(first);
    expect(onReplace).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Choose an alternative" })).toBeNull();
  });
});
