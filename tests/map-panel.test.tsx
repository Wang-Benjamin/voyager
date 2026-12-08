// @vitest-environment jsdom
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MapPanel } from "@/components/map-panel";
import { ApiError } from "@/lib/client/api";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import { commuteSignature, dayCommutes } from "@/lib/domain/commute";
import type { Activity, RouteResult } from "@/lib/domain/schema";
import type { RouteState } from "@/lib/client/route-state";

const mocks = vi.hoisted(() => ({
  calculate: vi.fn(),
  mode: "connected" as "connected" | "demo",
  loading: false,
}));
vi.mock("@/lib/client/commute-routes", () => ({ calculateCommuteRoute: mocks.calculate }));
vi.mock("@/components/providers", () => ({
  useSession: () => ({ mode: mocks.mode, loading: mocks.loading }),
}));
vi.mock("next/dynamic", () => ({
  default: () =>
    function ConnectedMapStub({ route }: { route: RouteResult | null }) {
      return <div data-testid="connected-map" data-route-source={route?.status} />;
    },
}));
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
function fixture() {
  const activities = makeDemoTrip(defaultTripInput())!.days[0].activities.slice(0, 3);
  return {
    activities,
    initialMode: "walk" as const,
    commutes: dayCommutes({ activities }, "walk"),
    editable: true,
    busy: false,
    selectedId: null,
    onTransportChange: vi.fn(),
    onSelect: vi.fn(),
    onRoute: vi.fn(),
  };
}
function roadRoute(activities: Activity[]): RouteResult {
  return {
    status: "live",
    path: activities.map((activity) => activity.location!),
    legs: activities.slice(0, -1).map((activity, index) => ({
      fromId: activity.id,
      toId: activities[index + 1].id,
      meters: 2000,
      minutes: 20,
    })),
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function elapse(milliseconds = 250) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
}
function mapSource() {
  return screen.getByTestId("connected-map").getAttribute("data-route-source");
}
beforeEach(() => {
  vi.useFakeTimers();
  mocks.calculate.mockReset().mockImplementation(() => new Promise(() => {}));
  mocks.mode = "connected";
  mocks.loading = false;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("automatic map routes", () => {
  it("debounces automatic queries and publishes Google totals without a Calculate button", async () => {
    const props = fixture();
    const job = deferred<RouteResult>();
    mocks.calculate.mockReturnValue(job.promise);
    render(<MapPanel {...props} />);
    expect(screen.queryByRole("button", { name: /Calculate/ })).toBeNull();
    expect(screen.getByRole("status", { name: "Calculating route" })).toBeTruthy();
    expect(props.onRoute).toHaveBeenLastCalledWith(
      null,
      commuteSignature(props.activities, ["walk", "walk"]),
      { status: "loading" },
    );
    await elapse(249);
    expect(mocks.calculate).not.toHaveBeenCalled();
    await elapse(1);
    expect(mocks.calculate).toHaveBeenCalledOnce();
    expect(mocks.calculate.mock.calls[0].slice(0, 2)).toEqual([props.activities, props.commutes]);
    const result = roadRoute(props.activities);
    await act(async () => job.resolve(result));
    expect(props.onRoute).toHaveBeenLastCalledWith(
      result,
      commuteSignature(props.activities, ["walk", "walk"]),
      { status: "ready" },
    );
    expect(mapSource()).toBe("live");
    expect(screen.getByText("40 min travel")).toBeTruthy();
    expect(screen.getByText(/Google route estimate.*Driving excludes live traffic/)).toBeTruthy();
  });
  it("makes one StrictMode request and stays stable with recreated arrays and an inline parent callback", async () => {
    const props = fixture();
    mocks.calculate.mockResolvedValue(roadRoute(props.activities));
    function Harness() {
      const [reported, setReported] = useState<RouteState | null>(null);
      return (
        <>
          <MapPanel
            {...props}
            activities={props.activities.map((activity) => ({ ...activity }))}
            commutes={props.commutes.map((leg) => ({ ...leg }))}
            onRoute={(route, signature, state) => {
              props.onRoute(route, signature, state);
              setReported(state ?? null);
            }}
          />
          <output data-testid="reported">{reported?.status}</output>
        </>
      );
    }
    render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    );
    await elapse();
    expect(mocks.calculate).toHaveBeenCalledOnce();
    expect(screen.getByTestId("reported").textContent).toBe("ready");
    expect(props.onRoute.mock.calls.length).toBeLessThanOrEqual(3);
    await elapse(1000);
    expect(mocks.calculate).toHaveBeenCalledOnce();
  });
  it("cancels pending debounces and queries only the final places and modes", async () => {
    const props = fixture();
    const { rerender } = render(<MapPanel {...props} />);
    await elapse(100);
    rerender(
      <MapPanel {...props} commutes={dayCommutes({ activities: props.activities }, "bicycle")} />,
    );
    await elapse(100);
    const activities = props.activities.map((activity, index) =>
      index === 1 ? { ...activity, location: { lat: 1, lng: 2 } } : activity,
    );
    const commutes = dayCommutes({ activities }, "bicycle");
    rerender(<MapPanel {...props} activities={activities} commutes={commutes} />);
    await elapse(249);
    expect(mocks.calculate).not.toHaveBeenCalled();
    await elapse(1);
    expect(mocks.calculate).toHaveBeenCalledOnce();
    expect(mocks.calculate.mock.calls[0].slice(0, 2)).toEqual([activities, commutes]);
  });
  it.each(["mode", "location", "order", "replacement"])(
    "automatically refreshes a changed %s signature",
    async (change) => {
      const props = fixture();
      mocks.calculate.mockImplementation(async (activities: Activity[]) => roadRoute(activities));
      const { rerender } = render(<MapPanel {...props} />);
      await elapse();
      let activities = props.activities;
      if (change === "location")
        activities = activities.map((activity, index) =>
          index === 1 ? { ...activity, location: { lat: 0, lng: 0.1 } } : activity,
        );
      if (change === "order") activities = [...activities].reverse();
      if (change === "replacement")
        activities = activities.map((activity, index) =>
          index === 1 ? { ...activity, id: "replacement-stop" } : activity,
        );
      const commutes = dayCommutes({ activities }, change === "mode" ? "transit" : "walk");
      rerender(<MapPanel {...props} activities={activities} commutes={commutes} />);
      expect(mapSource()).toBeNull();
      await elapse();
      expect(mocks.calculate).toHaveBeenCalledTimes(2);
      expect(props.onRoute).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: "live" }),
        commuteSignature(
          activities,
          commutes.map((leg) => leg.mode),
        ),
        { status: "ready" },
      );
    },
  );
  it("aborts active queries and ignores old responses after switching modes", async () => {
    const props = fixture();
    const oldJob = deferred<RouteResult>();
    const newJob = deferred<RouteResult>();
    mocks.calculate.mockReturnValueOnce(oldJob.promise).mockReturnValueOnce(newJob.promise);
    const { rerender } = render(<MapPanel {...props} />);
    await elapse();
    const signal = mocks.calculate.mock.calls[0][2] as AbortSignal;
    const commutes = dayCommutes({ activities: props.activities }, "bicycle");
    rerender(<MapPanel {...props} commutes={commutes} />);
    expect(signal.aborted).toBe(true);
    await act(async () => oldJob.resolve(roadRoute(props.activities)));
    expect(props.onRoute).toHaveBeenLastCalledWith(
      null,
      commuteSignature(props.activities, ["bicycle", "bicycle"]),
      { status: "loading" },
    );
    expect(screen.queryByText("40 min travel")).toBeNull();
    await elapse();
    await act(async () => newJob.resolve(roadRoute(props.activities)));
    expect(mocks.calculate).toHaveBeenCalledTimes(2);
    expect(props.onRoute.mock.calls.filter(([, , state]) => state.status === "ready")).toHaveLength(
      1,
    );
  });
  it("reuses cached routes across day and schedule changes without another request", async () => {
    const props = fixture();
    mocks.calculate.mockImplementation(async (activities: Activity[]) => roadRoute(activities));
    const { rerender } = render(<MapPanel {...props} />);
    await elapse();
    rerender(
      <MapPanel {...props} commutes={dayCommutes({ activities: props.activities }, "drive")} />,
    );
    await elapse();
    rerender(
      <MapPanel
        {...props}
        activities={props.activities.map((activity) => ({ ...activity, startTime: "15:00" }))}
      />,
    );
    expect(mapSource()).toBe("live");
    await elapse(1000);
    expect(mocks.calculate).toHaveBeenCalledTimes(2);
    expect(props.onRoute).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "live" }),
      commuteSignature(props.activities, ["walk", "walk"]),
      { status: "ready" },
    );
  });
  it("bounds the page cache to twenty route signatures", async () => {
    const props = fixture();
    mocks.calculate.mockImplementation(async (activities: Activity[]) => roadRoute(activities));
    const { rerender } = render(<MapPanel {...props} />);
    await elapse();
    for (let index = 1; index <= 20; index++) {
      const activities = props.activities.map((activity, stopIndex) =>
        stopIndex === 1 ? { ...activity, location: { lat: 0, lng: index * 0.001 } } : activity,
      );
      rerender(
        <MapPanel
          {...props}
          activities={activities}
          commutes={dayCommutes({ activities }, "walk")}
        />,
      );
      await elapse();
    }
    expect(mocks.calculate).toHaveBeenCalledTimes(21);
    rerender(<MapPanel {...props} />);
    await elapse();
    expect(mocks.calculate).toHaveBeenCalledTimes(22);
  });
  it.each(["PROVIDER_FAILED", "QUOTA_REACHED"])(
    "keeps %s failures stable without local totals and supports Retry",
    async (code) => {
      const props = fixture();
      mocks.calculate.mockRejectedValue(
        new ApiError("Road route is unavailable.", code, code === "QUOTA_REACHED" ? 429 : 502),
      );
      const { rerender } = render(<MapPanel {...props} />);
      await elapse();
      expect(screen.getByText("Road route is unavailable.")).toBeTruthy();
      expect(props.onRoute).toHaveBeenLastCalledWith(
        null,
        commuteSignature(props.activities, ["walk", "walk"]),
        { status: "error", message: "Road route is unavailable." },
      );
      expect(props.onRoute.mock.calls.every(([route]) => route === null)).toBe(true);
      expect(mapSource()).toBeNull();
      rerender(
        <MapPanel {...props} activities={[...props.activities]} commutes={[...props.commutes]} />,
      );
      await elapse(2000);
      expect(mocks.calculate).toHaveBeenCalledOnce();
      mocks.calculate.mockResolvedValue(roadRoute(props.activities));
      fireEvent.click(screen.getByRole("button", { name: "Retry route" }));
      expect(screen.queryByRole("button", { name: "Retry route" })).toBeNull();
      await elapse();
      expect(mocks.calculate).toHaveBeenCalledTimes(2);
      expect(screen.getByText("40 min travel")).toBeTruthy();
    },
  );
  it("remembers failed signatures across navigation until Retry is requested", async () => {
    const props = fixture();
    mocks.calculate
      .mockRejectedValueOnce(new ApiError("No walking route."))
      .mockImplementation(async (activities: Activity[]) => roadRoute(activities));
    const { rerender } = render(<MapPanel {...props} />);
    await elapse();
    rerender(
      <MapPanel {...props} commutes={dayCommutes({ activities: props.activities }, "bicycle")} />,
    );
    await elapse();
    rerender(<MapPanel {...props} />);
    expect(screen.getByText("No walking route.")).toBeTruthy();
    await elapse(1000);
    expect(mocks.calculate).toHaveBeenCalledTimes(2);
  });
  it.each(["illustrative", "unavailable"] as const)(
    "does not promote a %s response to Google data",
    async (status) => {
      const props = fixture();
      mocks.calculate.mockResolvedValue({ ...roadRoute(props.activities), status });
      render(<MapPanel {...props} />);
      await elapse();
      expect(screen.getByText(/Google travel times are unavailable for this route/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Retry route" })).toBeTruthy();
      expect(props.onRoute.mock.calls.every(([route]) => route === null)).toBe(true);
      expect(screen.queryByText("40 min travel")).toBeNull();
    },
  );
  it.each(["location", "missing-leg", "nonfinite", "negative", "one-stop"])(
    "reports unavailable for %s inputs without querying",
    async (invalid) => {
      const props = fixture();
      let activities = props.activities;
      if (invalid === "location")
        activities = activities.map((activity, index) =>
          index === 1 ? { ...activity, location: null } : activity,
        );
      if (invalid === "one-stop") activities = activities.slice(0, 1);
      let commutes = dayCommutes({ activities }, "walk");
      if (invalid === "missing-leg") commutes = commutes.slice(0, 1);
      if (invalid === "nonfinite")
        commutes = commutes.map((leg) => ({ ...leg, minutes: Number.NaN }));
      if (invalid === "negative") commutes = commutes.map((leg) => ({ ...leg, meters: -1 }));
      render(<MapPanel {...props} activities={activities} commutes={commutes} />);
      await elapse(1000);
      expect(mocks.calculate).not.toHaveBeenCalled();
      expect(props.onRoute).toHaveBeenLastCalledWith(
        null,
        commuteSignature(
          activities,
          commutes.map((leg) => leg.mode),
        ),
        expect.objectContaining({ status: "unavailable" }),
      );
      expect(screen.queryByRole("button", { name: "Retry route" })).toBeNull();
    },
  );
  it("waits for the connected session to finish loading before dispatching", async () => {
    const props = fixture();
    mocks.loading = true;
    const { rerender } = render(<MapPanel {...props} />);
    await elapse(1000);
    expect(mocks.calculate).not.toHaveBeenCalled();
    expect(props.onRoute).toHaveBeenLastCalledWith(null, expect.any(String), { status: "loading" });
    mocks.loading = false;
    rerender(<MapPanel {...props} />);
    await elapse();
    expect(mocks.calculate).toHaveBeenCalledOnce();
  });
  it("queries read-only users during saves without changing transport or writing storage", async () => {
    const props = fixture();
    const snapshot = structuredClone({ activities: props.activities, commutes: props.commutes });
    const write = vi.spyOn(Storage.prototype, "setItem");
    mocks.calculate.mockResolvedValue(roadRoute(props.activities));
    render(<MapPanel {...props} editable={false} busy />);
    expect(
      (screen.getByRole("combobox", { name: "Map travel mode" }) as HTMLSelectElement).disabled,
    ).toBe(true);
    await elapse();
    expect(mocks.calculate).toHaveBeenCalledOnce();
    expect(props.onTransportChange).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect({ activities: props.activities, commutes: props.commutes }).toEqual(snapshot);
  });
  it("keeps Demo illustrative and never calls Google", async () => {
    const props = fixture();
    mocks.mode = "demo";
    const { rerender } = render(<MapPanel {...props} />);
    expect(screen.getByLabelText("Illustrative activity map")).toBeTruthy();
    expect(props.onRoute).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "illustrative" }),
      expect.any(String),
      { status: "local" },
    );
    rerender(
      <MapPanel {...props} commutes={dayCommutes({ activities: props.activities }, "transit")} />,
    );
    await elapse(1000);
    expect(mocks.calculate).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Calculate|Retry route/ })).toBeNull();
  });
  it("cancels a pending timer on unmount", async () => {
    const { unmount } = render(<MapPanel {...fixture()} />);
    await elapse(100);
    unmount();
    await elapse();
    expect(mocks.calculate).not.toHaveBeenCalled();
  });
  it("aborts active requests and ignores completion after unmount", async () => {
    const props = fixture();
    const job = deferred<RouteResult>();
    mocks.calculate.mockReturnValue(job.promise);
    const { unmount } = render(<MapPanel {...props} />);
    await elapse();
    const signal = mocks.calculate.mock.calls[0][2] as AbortSignal;
    unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => job.resolve(roadRoute(props.activities)));
    expect(props.onRoute.mock.calls.every(([route]) => route === null)).toBe(true);
  });
});
