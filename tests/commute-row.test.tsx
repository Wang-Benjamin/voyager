// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CommuteRow } from "@/components/commute-row";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import type { Activity, TripInput } from "@/lib/domain/schema";

vi.mock("@/components/ui", async (original) => ({
  ...(await original<typeof import("@/components/ui")>()),
  AppSelect: ({
    value,
    onChange,
    options,
    label,
    disabled,
  }: {
    value: string;
    onChange: (value: string) => void;
    options: { value: string; label: string }[];
    label: string;
    disabled?: boolean;
  }) => (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

const sample = makeDemoTrip(defaultTripInput())!.days[0].activities;
const from: Activity = {
  ...sample[0],
  name: "Museum",
  startTime: "09:00",
  duration: 30,
  location: { lat: 0, lng: 0 },
};
const to: Activity = {
  ...sample[1],
  name: "Garden",
  startTime: "11:00",
  location: { lat: 0, lng: 0.01 },
};
const base = {
  from,
  to,
  mode: "walk" as const,
  editable: true,
  busy: false,
  onModeChange: vi.fn(),
};

afterEach(cleanup);

describe("per-leg commute controls", () => {
  it("identifies the adjacent places and separates travel estimates from the buffer", () => {
    render(<CommuteRow {...base} />);
    expect(screen.getByRole("group", { name: "Travel from Museum to Garden" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Transport from Museum to Garden" })).toBeTruthy();
    expect(screen.getByText(/Estimated .* km · .* travel/)).toBeTruthy();
    expect(screen.getByText("+ 5 min buffer")).toBeTruthy();
    expect(screen.queryByText(/Tight connection/)).toBeNull();
  });

  it("forwards a selected mode and labels approximate public transit information", () => {
    const changes = vi.fn();
    function EditableLeg() {
      const [mode, setMode] = useState<TripInput["transport"]>("walk");
      return (
        <CommuteRow
          {...base}
          mode={mode}
          onModeChange={(next) => {
            changes(next);
            setMode(next);
          }}
        />
      );
    }
    render(<EditableLeg />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "transit" } });
    expect(changes).toHaveBeenCalledWith("transit");
    expect(screen.getByText(/Rough public transit estimate/)).toBeTruthy();
    expect(screen.getByText(/actual timetables and live traffic are not included/)).toBeTruthy();
  });

  it("reports missing coordinates as unavailable rather than zero travel", () => {
    render(<CommuteRow {...base} from={{ ...from, location: null }} />);
    expect(screen.getByText("Travel estimate unavailable. Verify both locations.")).toBeTruthy();
    expect(screen.queryByText(/0 m · 0 min/)).toBeNull();
    expect(screen.queryByText(/earliest estimated arrival/)).toBeNull();
  });

  it("keeps zero-distance travel distinct from its five-minute buffer", () => {
    render(<CommuteRow {...base} to={{ ...to, startTime: "09:32", location: from.location }} />);
    expect(screen.getByText("Estimated 0 m · 0 min travel")).toBeTruthy();
    expect(screen.getByText("+ 5 min buffer")).toBeTruthy();
    expect(screen.getByText(/earliest estimated arrival 09:35 including the buffer/)).toBeTruthy();
    expect(screen.getByText(/2 min available between visits/)).toBeTruthy();
  });

  it("explains overlapping visits without inventing an available travel gap", () => {
    render(<CommuteRow {...base} to={{ ...to, startTime: "09:15" }} />);
    expect(screen.getByText(/visits overlap by 15 min/)).toBeTruthy();
    expect(screen.queryByText(/-15 min available/)).toBeNull();
  });

  it("labels an estimated arrival after midnight as the following day", () => {
    render(
      <CommuteRow
        {...base}
        from={{ ...from, startTime: "23:40", duration: 18 }}
        to={{ ...to, startTime: "23:59", location: from.location }}
      />,
    );
    expect(screen.getByText(/earliest estimated arrival 00:03 \(\+1 day\)/)).toBeTruthy();
  });

  it("disables editing while saving and renders a plain mode for viewers", () => {
    const { rerender } = render(<CommuteRow {...base} busy />);
    expect((screen.getByRole("combobox") as HTMLSelectElement).disabled).toBe(true);
    rerender(<CommuteRow {...base} mode="transit" editable={false} />);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("Public transit", { exact: true })).toBeTruthy();
  });

  it("distinguishes an explicit Google transit result from a local estimate", () => {
    render(
      <CommuteRow
        {...base}
        mode="transit"
        estimate={{
          fromId: from.id,
          toId: to.id,
          mode: "transit",
          source: "google",
          rough: false,
          meters: 2400,
          minutes: 17,
          bufferMinutes: 5,
        }}
      />,
    );
    expect(screen.getByText("Google Maps route estimate 2.4 km · 17 min travel")).toBeTruthy();
    expect(screen.getByText(/departure time is not matched to your trip date/)).toBeTruthy();
    expect(screen.queryByText(/Rough public transit estimate/)).toBeNull();
  });

  it.each(["transit", "drive"] as const)(
    "hides local %s numbers, notes and warnings while Google routing loads",
    (mode) => {
      render(
        <CommuteRow
          {...base}
          mode={mode}
          to={{ ...to, startTime: "09:31" }}
          routeState={{ status: "loading" }}
        />,
      );
      expect(screen.getByText("Calculating Google Maps travel time…")).toBeTruthy();
      expect(
        screen.getByRole("status", { name: "Calculating Google Maps travel time" }),
      ).toBeTruthy();
      expect((screen.getByRole("combobox") as HTMLSelectElement).disabled).toBe(false);
      expect(screen.getByText("+ 5 min buffer")).toBeTruthy();
      expect(screen.queryByText(/Estimated .* travel/)).toBeNull();
      expect(screen.queryByText(/Tight connection/)).toBeNull();
      expect(screen.queryByText(/Rough public transit/)).toBeNull();
      expect(screen.queryByText(/parking time/)).toBeNull();
    },
  );

  it("shows a Google error without falling back to local travel numbers or a retry action", () => {
    render(
      <CommuteRow
        {...base}
        mode="transit"
        to={{ ...to, startTime: "09:31" }}
        routeState={{
          status: "error",
          message: "Routes are temporarily unavailable. Retry in the map panel.",
        }}
      />,
    );
    expect(screen.getByText("Google Maps travel time unavailable.")).toBeTruthy();
    expect(
      screen.getByText("Routes are temporarily unavailable. Retry in the map panel."),
    ).toBeTruthy();
    expect(screen.getByText("+ 5 min buffer")).toBeTruthy();
    expect(screen.queryByText(/Estimated .* travel/)).toBeNull();
    expect(screen.queryByText(/Rough public transit/)).toBeNull();
    expect(screen.queryByText(/Tight connection/)).toBeNull();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  });

  it("asks to verify locations for an unavailable connected leg instead of showing zero travel", () => {
    render(
      <CommuteRow
        {...base}
        from={{ ...from, location: null }}
        routeState={{ status: "unavailable" }}
      />,
    );
    expect(
      screen.getByText("Google Maps travel time unavailable. Verify both locations."),
    ).toBeTruthy();
    expect(screen.queryByText(/Estimated .* travel/)).toBeNull();
    expect(screen.queryByText(/0 m · 0 min/)).toBeNull();
    expect(screen.queryByText(/Tight connection/)).toBeNull();
  });

  it("uses a ready Google leg for both travel metrics and arrival warnings", () => {
    render(
      <CommuteRow
        {...base}
        to={{ ...to, startTime: "09:31" }}
        routeState={{ status: "ready" }}
        estimate={{
          fromId: from.id,
          toId: to.id,
          mode: "walk",
          source: "google",
          rough: false,
          meters: 2800,
          minutes: 33,
          bufferMinutes: 5,
        }}
      />,
    );
    expect(screen.getByText("Google Maps route estimate 2.8 km · 33 min travel")).toBeTruthy();
    expect(screen.getByText(/earliest estimated arrival 10:08/)).toBeTruthy();
    expect(screen.queryByText(/^Estimated .* travel/)).toBeNull();
  });

  it("does not use a local or stale-mode leg when connected routing claims readiness", () => {
    const { rerender } = render(
      <CommuteRow {...base} to={{ ...to, startTime: "09:31" }} routeState={{ status: "ready" }} />,
    );
    expect(screen.getByText("Google Maps travel time unavailable.")).toBeTruthy();
    expect(screen.queryByText(/Estimated .* travel/)).toBeNull();
    rerender(
      <CommuteRow
        {...base}
        to={{ ...to, startTime: "09:31" }}
        routeState={{ status: "ready" }}
        estimate={{
          fromId: from.id,
          toId: to.id,
          mode: "drive",
          source: "google",
          rough: false,
          meters: 9876,
          minutes: 99,
          bufferMinutes: 5,
        }}
      />,
    );
    expect(screen.getByText("Google Maps travel time unavailable.")).toBeTruthy();
    expect(screen.queryByText(/99 min/)).toBeNull();
    expect(screen.queryByText(/Tight connection/)).toBeNull();
  });

  it("removes previously displayed Google metrics when a new request starts or fails", () => {
    const google = {
      fromId: from.id,
      toId: to.id,
      mode: "walk" as const,
      source: "google" as const,
      rough: false,
      meters: 2800,
      minutes: 33,
      bufferMinutes: 5,
    };
    const { rerender } = render(
      <CommuteRow
        {...base}
        to={{ ...to, startTime: "09:31" }}
        routeState={{ status: "ready" }}
        estimate={google}
      />,
    );
    expect(screen.getByText(/2\.8 km · 33 min travel/)).toBeTruthy();
    rerender(
      <CommuteRow
        {...base}
        to={{ ...to, startTime: "09:31" }}
        routeState={{ status: "loading" }}
        estimate={google}
      />,
    );
    expect(screen.getByText("Calculating Google Maps travel time…")).toBeTruthy();
    expect(screen.queryByText(/2\.8 km · 33 min travel/)).toBeNull();
    expect(screen.queryByText(/Tight connection/)).toBeNull();
    rerender(
      <CommuteRow
        {...base}
        to={{ ...to, startTime: "09:31" }}
        routeState={{ status: "error" }}
        estimate={google}
      />,
    );
    expect(screen.getByText("Google Maps travel time unavailable.")).toBeTruthy();
    expect(screen.queryByText(/2\.8 km · 33 min travel/)).toBeNull();
    expect(screen.queryByText(/Tight connection/)).toBeNull();
  });
});
